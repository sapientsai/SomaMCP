// Clients known by a client ID metadata document (draft-ietf-oauth-client-id-metadata-document): the
// `client_id` is an https URL, and the JSON there says who the client is and where it may return. Nothing
// is registered. Opt-in, through `clientIdDocuments`.
//
// /oauth/authorize is open to anyone, so without `allow` a stranger could have this server fetch any URL.
// A Worker can't check what address a name resolves to, so the list is the only guard against that.
import type { Either } from "functype"
import { Left, List, Option, Right, Try } from "functype"
import { z } from "zod"

import type { Logger } from "../types/server.js"
import { OAuthError as Errors, type OAuthError } from "./errors.js"
import type { ClientDocument, Records, RegisteredClient } from "./records.js"
import { type Fetch, fetchJson } from "./remote.js"

/**
 * - `allow` — which documents to accept: a host, such as `claude.ai`, for any document on it, or one
 *   document's URL. A host matches exactly, port included, and never its subdomains. List only public hosts
 *   you trust to say who a client is. An empty list accepts none, and ends the sessions such clients hold.
 */
export type ClientIdDocuments = { readonly allow: ReadonlyArray<string> }

/** The draft suggests 5 KB (§10.11). */
const MAX_BYTES = 5 * 1024

/** In seconds: how long a document counts as fresh, whatever its `Cache-Control` says, and without one. */
const FRESH = { least: 300, most: 86_400, unsaid: 3_600 } as const

/** How long past that a document is kept, for when it can't be fetched again. */
const STALE = 86_400

/** How long to go on with a stale document before asking for it again. */
const RETRY = 60

const strings = z.array(z.string())

const documentSchema = z.object({
  client_id: z.string(),
  client_name: z.string().optional(),
  client_uri: z.string().optional(),
  grant_types: strings.optional(),
  jwks: z.object({ keys: z.array(z.record(z.string(), z.unknown())) }).optional(),
  jwks_uri: z.string().optional(),
  redirect_uris: strings.min(1),
  response_types: strings.optional(),
  token_endpoint_auth_method: z.string().optional(),
  token_endpoint_auth_methods_supported: strings.min(1).optional(),
})

const hasPath = (url: URL): boolean => url.pathname !== "/"

/**
 * Whether `id` is a Client Identifier URL (§3). It must be written the way a parser writes it back, which
 * rules out dot segments, a default port, and any spelling that two readers could take for two hosts.
 */
const isDocumentUrl = (id: string): boolean =>
  Try(() => new URL(id))
    .toOption()
    .exists(
      (url) =>
        url.protocol === "https:" &&
        url.href === id &&
        url.username === "" &&
        url.password === "" &&
        !id.includes("#") &&
        !id.includes("@") &&
        hasPath(url),
    )

const isHost = (entry: string): boolean =>
  // A parser takes `*` in a host as it is, but nothing here reads one as a wildcard.
  !entry.includes("*") &&
  Try(() => new URL(`https://${entry}`))
    .toOption()
    .exists((url) => url.host === entry && url.href === `https://${entry}/`)

/** @interop Refused when the server is created: the factory has no other way to report a bad config. */
const checkAllowed = (allow: ReadonlyArray<string>): void => {
  const bad = allow.filter((entry) => !(isHost(entry) || isDocumentUrl(entry)))
  if (bad.length > 0)
    throw new Error(
      `[somamcp/oauth] clientIdDocuments.allow takes hosts, such as claude.ai, and the https URLs of documents; got "${bad.join('", "')}".`,
    )
}

const hostOf = (url: string): string =>
  Try(() => new URL(url).host).fold(
    () => "",
    (host) => host,
  )

/** Whether a `client_id` is meant as a document's URL: the ids this server gives out never look like one. */
export const namesDocument = (clientId: string): boolean => /^https?:/i.test(clientId)

/** How a client known by its document proves who it is, in the order this server prefers. */
export type ClientMethod = "none" | "private_key_jwt"

export type ClientDocumentsSettings = ClientIdDocuments & {
  /** Whether `private_key_jwt` is on offer. Then a client whose document has it must use it (CIMD §5). */
  readonly authenticates: boolean
  readonly fetch: Fetch
  /** Identifiers of this server and the ones its tokens are for: a client may not go by one of them (§10.1). */
  readonly reserved: (url: string) => boolean
}

export const createClientDocuments = (
  { allow, authenticates, fetch, reserved }: ClientDocumentsSettings,
  records: Records,
  logger: Pick<Logger, "warn">,
) => {
  checkAllowed(allow)
  const allowed = List(allow)
  const hosts = allowed.map((entry) => (isHost(entry) ? entry : hostOf(entry)))

  /** How the client with `methods` proves who it is here, or none when this server supports nothing it offers. */
  const methodOf = (methods: ReadonlyArray<string>): Option<ClientMethod> =>
    Option<ClientMethod>("private_key_jwt")
      .filter((method) => authenticates && methods.includes(method))
      .orElse(() => Option<ClientMethod>("none").filter((method) => methods.includes(method)))

  /** Why `clientId` is refused before anything is fetched, if it is. */
  const refusal = (clientId: string): Option<OAuthError> => {
    if (!isDocumentUrl(clientId))
      return Option(Errors.clientDocumentRefused("The client_id is not a URL that can name a client's document."))
    if (!allowed.contains(clientId) && !allowed.contains(hostOf(clientId)))
      return Option(Errors.clientDocumentRefused("This server does not accept clients from that address."))
    if (reserved(clientId))
      return Option(Errors.clientDocumentRefused("The client_id is the address of a server, not of a client."))
    return Option.none()
  }

  /** Whether a client's keys may be fetched from `url`: the list that says which documents may be. */
  const takesKeysFrom = (url: string): boolean => url.startsWith("https://") && hosts.contains(hostOf(url))

  /** What `body` says about the client, or why it can't be used. */
  const readDocument = (clientId: string, body: unknown): Either<string, ClientDocument> => {
    const parsed = documentSchema.safeParse(body)
    if (!parsed.success) return Left("it is not a client's metadata, or lacks redirect_uris")
    const document = parsed.data
    if (document.client_id !== clientId) return Left("its client_id is not its own address")
    const raw = body as Record<string, unknown>
    if ("client_secret" in raw || "client_secret_expires_at" in raw) return Left("it holds a client_secret")
    const single = Option(document.token_endpoint_auth_method)
    const methods = Option(document.token_endpoint_auth_methods_supported).getOrElse(() =>
      single.fold(
        // Not RFC 7591's client_secret_basic, which no public document can use (§5).
        () => ["none"],
        (method) => [method],
      ),
    )
    if (single.exists((method) => !methods.includes(method)))
      return Left("its token_endpoint_auth_method is not among its token_endpoint_auth_methods_supported")
    if (methods.some((method) => method.startsWith("client_secret")))
      return Left("it names an authentication method that needs a shared secret")
    if (methodOf(methods).isNone()) return Left("it offers no authentication method this server supports")
    // Unset, RFC 7591's defaults. Grants this server doesn't know are passed over, not refused.
    const grantTypes = document.grant_types ?? ["authorization_code"]
    if (!grantTypes.includes("authorization_code") || !(document.response_types ?? ["code"]).includes("code"))
      return Left("it doesn't use the authorization code grant")
    if (methodOf(methods).contains("private_key_jwt") && document.jwks === undefined && document.jwks_uri === undefined)
      return Left("it offers private_key_jwt and names no keys")
    if (document.jwks !== undefined && document.jwks_uri !== undefined) return Left("it has both jwks and jwks_uri")
    if (document.jwks?.keys.some((key) => "d" in key || "k" in key)) return Left("it holds a private key")
    if (Option(document.jwks_uri).exists((uri) => !takesKeysFrom(uri)))
      return Left("its jwks_uri is not at an address this server accepts")
    return Right({
      authMethods: methods,
      clientId,
      clientName: document.client_name,
      clientUri: document.client_uri,
      grantTypes,
      jwks: document.jwks,
      jwksUri: document.jwks_uri,
      redirectUris: document.redirect_uris,
    })
  }

  const keep = async (document: ClientDocument, maxAge: Option<number>, askedAt: Date): Promise<void> => {
    const fresh = Math.min(
      Math.max(
        maxAge.getOrElse(() => FRESH.unsaid),
        FRESH.least,
      ),
      FRESH.most,
    )
    await records.clientDocuments.save(document, { askedAt, fresh, keep: fresh + STALE })
  }

  const fetchDocument = async (
    clientId: string,
    last: Option<ClientDocument>,
  ): Promise<Either<OAuthError, ClientDocument>> => {
    const askedAt = new Date()
    return (await fetchJson(fetch, clientId, MAX_BYTES)).foldAsync<Either<OAuthError, ClientDocument>>(
      async (problem) => {
        // Gone, or moved: the client's doing, as a document that fails its checks is.
        if (problem._tag === "Unusable" || !problem.transient) return refused(clientId, problem.reason, askedAt)
        return last.foldAsync<Either<OAuthError, ClientDocument>>(
          () => {
            logger.warn(`[somamcp/oauth] no client document at ${clientId}: ${problem.reason}.`)
            return Left(Errors.clientDocumentUnavailable())
          },
          // The last good copy, until it is too old to trust: an outage at the client's host signs no one out.
          async (document) => {
            logger.warn(
              `[somamcp/oauth] could not fetch the client document at ${clientId} again (${problem.reason}); using the last one.`,
            )
            await records.clientDocuments.postpone(document.clientId, RETRY)
            return Right(document)
          },
        )
      },
      async ({ body, maxAge }) =>
        readDocument(clientId, body).foldAsync<Either<OAuthError, ClientDocument>>(
          (reason) => refused(clientId, reason, askedAt),
          async (document) => {
            await keep(document, maxAge, askedAt)
            return Right(document)
          },
        ),
    )
  }

  /** A document that is gone, or says something else now, replaces the last good one: the client changed it. */
  const refused = async (
    clientId: string,
    reason: string,
    askedAt: Date,
  ): Promise<Either<OAuthError, ClientDocument>> => {
    logger.warn(`[somamcp/oauth] refused the client document at ${clientId}: ${reason}.`)
    await records.clientDocuments.drop(clientId, askedAt, FRESH.least)
    return Left(Errors.clientDocumentRefused(`The client's document can't be used: ${reason}.`))
  }

  /** The client whose document is at `clientId`, from the store while it is fresh. */
  const find = (clientId: string): Promise<Either<OAuthError, ClientDocument>> =>
    refusal(clientId).foldAsync<Either<OAuthError, ClientDocument>>(
      async () => {
        // One kept since before `identityAssertions` was unset may offer nothing this server supports now.
        const kept = (await records.clientDocuments.find(clientId)).filter((record) =>
          methodOf(record.document.authMethods).isSome(),
        )
        return kept
          .filter((record) => record.freshUntil.getTime() > Date.now())
          .foldAsync<Either<OAuthError, ClientDocument>>(
            () =>
              fetchDocument(
                clientId,
                kept.map((record) => record.document),
              ),
            (record) => Right(record.document),
          )
      },
      (problem) => Left(problem),
    )

  return { find, methodOf, refusal, takesKeysFrom }
}

/** The document as the rest of the server sees any client. */
export const clientFrom = (document: ClientDocument): RegisteredClient => ({
  callbackUrl: document.redirectUris[0] ?? "",
  clientId: document.clientId,
  metadata: { client_name: document.clientName, client_uri: document.clientUri },
  redirectUris: document.redirectUris,
  registeredAt: new Date(),
  source: "cimd",
})
