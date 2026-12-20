// Dynamic client registration (RFC 7591), and which redirect URIs a client may register.
import type { Either } from "functype"
import { Left, List, Option, Right, Try } from "functype"
import { z } from "zod"

import type { Logger } from "../types/server.js"
import { clientFrom, type createClientDocuments, namesDocument } from "./clientDocuments.js"
import { OAuthError } from "./errors.js"
import type { ClientDocument, Records, RegisteredClient } from "./records.js"
import { randomHex, randomToken } from "./secrets.js"

/** With no patterns configured, only loopback redirect URIs, for native clients (RFC 8252 §7.3). */
const LOOPBACK_ONLY = ["http://localhost:*", "http://127.0.0.1:*"]

const LOOPBACK_HOSTS = ["localhost", "127.0.0.1", "[::1]"]

const DEFAULT_PORT = { http: "80", https: "443" } as const

type Scheme = keyof typeof DEFAULT_PORT

/**
 * An allowed redirect URI, parsed from a pattern: a literal scheme and host, a port (`*` for any,
 * loopback only), and a glob over the path and query.
 */
export type RedirectPattern = {
  readonly host: string
  readonly path: RegExp
  readonly port: string
  readonly scheme: Scheme
}

/** `scheme://host[:port][path]`. The host is a DNS name, an IPv4 address or a bracketed IPv6 one. */
const PATTERN = /^(https?):\/\/(\[[0-9a-f:.]+\]|[a-z0-9.-]+)(?::(\*|\d{1,5}))?(\/.*)?$/i

const SHAPE =
  "A pattern is http(s)://host[:port][/path]: the scheme and host are literal, * and ? match only in the path, a * port is allowed only on loopback, and http only on loopback."

/** A path glob as an anchored regular expression: `*` matches any run of characters, `?` exactly one. */
const globToRegExp = (glob: string): RegExp =>
  new RegExp(
    `^${[...glob]
      .map((char) => (char === "*" ? ".*" : char === "?" ? "." : char.replace(/[.+^${}()|[\]\\]/g, "\\$&")))
      .join("")}$`,
  )

const parsePattern = (pattern: string): Either<string, RedirectPattern> =>
  Option(PATTERN.exec(pattern))
    .toEither(`"${pattern}" is not a pattern this server accepts`)
    .flatMap(([, scheme, host, port, path]) => {
      const lower = scheme.toLowerCase() as Scheme
      // The host as a browser reads it, so `127.1` or an upper-case name compares like the URI's.
      return (
        Try(() => new URL(`${lower}://${host}`).hostname)
          .toOption()
          .toEither(`"${pattern}" has a host that is not valid`)
          // Groups 3 and 4 are optional: a pattern without them leaves them undefined.
          .flatMap((name) => checkPattern(pattern, lower, name, Option(port), path))
      )
    })

const checkPattern = (
  pattern: string,
  lower: Scheme,
  name: string,
  portGlob: Option<string>,
  path: string | undefined,
): Either<string, RedirectPattern> => {
  const loopback = LOOPBACK_HOSTS.includes(name)
  const anyPort = portGlob.contains("*")
  if (lower === "http" && !loopback) return Left(`"${pattern}" uses http on a host that is not loopback`)
  if (anyPort && !loopback) return Left(`"${pattern}" allows any port on a host that is not loopback`)
  const portNumber = portGlob.filter((p) => p !== "*").map(Number)
  if (portNumber.exists((n) => n < 1 || n > 65535)) return Left(`"${pattern}" has a port out of range`)
  return Right({
    host: name,
    // A pattern without a path allows any path on its origin.
    path: globToRegExp(Option(path).getOrElse(() => "*")),
    port: anyPort ? "*" : portNumber.map(String).getOrElse(() => DEFAULT_PORT[lower]),
    scheme: lower,
  })
}

/**
 * The redirect URI patterns to allow, or an error naming the first that is unsafe. Unset allows
 * loopback only; an empty list allows nothing.
 */
export const parseRedirectPatterns = (
  configured: Option<ReadonlyArray<string>>,
): Either<Error, ReadonlyArray<RedirectPattern>> =>
  configured
    .fold(
      (): ReadonlyArray<string> => LOOPBACK_ONLY,
      (patterns) => patterns,
    )
    .reduce<Either<Error, ReadonlyArray<RedirectPattern>>>(
      (parsed, pattern) =>
        parsed.flatMap((list) =>
          parsePattern(pattern).fold(
            (problem) =>
              Left<Error, ReadonlyArray<RedirectPattern>>(
                new Error(`[somamcp/oauth] allowedRedirectUriPatterns: ${problem}. ${SHAPE}`),
              ),
            (one) => Right<Error, ReadonlyArray<RedirectPattern>>([...list, one]),
          ),
        ),
      Right([]),
    )

const matches = (pattern: RedirectPattern, url: URL): boolean => {
  const scheme = url.protocol.slice(0, -1)
  if (scheme !== pattern.scheme) return false
  if (url.hostname !== pattern.host) return false
  const port = url.port === "" ? DEFAULT_PORT[pattern.scheme] : url.port
  if (pattern.port !== "*" && pattern.port !== port) return false
  return pattern.path.test(`${url.pathname}${url.search}`)
}

/**
 * Whether a client may register `uri`, or still use it. It must be an absolute URL with no user
 * name or password in it (`https://claude.ai@evil.example` hides its real host there) and no
 * fragment (RFC 6749 §3.1.2), and match one of `patterns` on its parsed scheme, host, port and path.
 */
export const isAllowedRedirectUri = (uri: string, patterns: ReadonlyArray<RedirectPattern>): boolean =>
  Try(() => new URL(uri))
    .toOption()
    .filter((url) => url.username === "" && url.password === "" && url.hash === "")
    .exists((url) => patterns.some((pattern) => matches(pattern, url)))

/**
 * Whether `uri` is `registered` but for its port, on loopback: a native client listens on whatever port it
 * gets (RFC 8252 §7.3), and Claude Code's document names none.
 */
const isLoopbackTwin = (registered: string, uri: string): boolean =>
  Try(() => [new URL(registered), new URL(uri)] as const)
    .toOption()
    .exists(
      ([known, asked]) =>
        known.protocol === "http:" &&
        asked.protocol === "http:" &&
        LOOPBACK_HOSTS.includes(asked.hostname) &&
        known.hostname === asked.hostname &&
        known.pathname === asked.pathname &&
        known.search === asked.search &&
        `${asked.username}${asked.password}${asked.hash}` === "",
    )

const optionalString = z.string().optional()

const registrationSchema = z.object({
  client_name: optionalString,
  client_uri: optionalString,
  contacts: z.array(z.string()).optional(),
  grant_types: z.array(z.string()).optional(),
  jwks: z.record(z.string(), z.unknown()).optional(),
  jwks_uri: optionalString,
  logo_uri: optionalString,
  policy_uri: optionalString,
  redirect_uris: z.array(z.string()).min(1),
  response_types: z.array(z.string()).optional(),
  scope: optionalString,
  software_id: optionalString,
  software_version: optionalString,
  token_endpoint_auth_method: optionalString,
  tos_uri: optionalString,
})

export type ClientRegistration = z.infer<typeof registrationSchema>

export type RegistrationResponse = ClientRegistration & {
  client_id: string
  client_id_issued_at: number
  client_secret: string
  client_secret_expires_at: 0
  grant_types: ReadonlyArray<string>
  response_types: ReadonlyArray<string>
  token_endpoint_auth_method: string
}

/** The most addresses one warning lists; the body cap still allows hundreds. */
const MAX_LOGGED_ADDRESSES = 10

/** The most characters of one client-sent value a warning keeps. */
const MAX_LOGGED_CHARS = 200

/** A client-sent value for a log line: cut to `MAX_LOGGED_CHARS`, then JSON-quoted so it stays on one line. */
const loggable = (value: string): string =>
  JSON.stringify(value.length > MAX_LOGGED_CHARS ? `${value.slice(0, MAX_LOGGED_CHARS)}…` : value)

/**
 * A refused URI's scheme and host, for a log line. The rest can hold a token or someone's details, and anyone
 * may send one, so it stays out. So does a host under any other scheme, such as a native app's: it can be any
 * text, and no pattern takes it.
 */
const addressOf = (uri: string): string =>
  Try(() => new URL(uri)).fold(
    () => "something that isn't a URL",
    ({ host, protocol }) => loggable(/^https?:$/.test(protocol) ? `${protocol}//${host}` : protocol),
  )

/**
 * The warning for a refused registration. It names the address of every refused URI, not just the first, so
 * the allow-list can be fixed in one pass: some clients register URIs on several hosts at once.
 * Everything in it came from the client, so each value is cut short and JSON-quoted.
 */
const refusalWarning = (refused: ReadonlyArray<string>, request: ClientRegistration): string => {
  const addresses = List(refused.map(addressOf)).distinct().toArray()
  const listed = addresses.slice(0, MAX_LOGGED_ADDRESSES).join(", ")
  const more = addresses.length > MAX_LOGGED_ADDRESSES ? ` and ${addresses.length - MAX_LOGGED_ADDRESSES} more` : ""
  const subject = refused.length === 1 ? "1 redirect URI is" : `${refused.length} redirect URIs are`
  const client = Option(request.client_name).fold(
    () => "",
    (name) => `client ${loggable(name)}, `,
  )
  const total = request.redirect_uris.length
  return `[somamcp/oauth] registration refused: ${subject} not in allowedRedirectUriPatterns: ${listed}${more} (${client}${total} URI${total === 1 ? "" : "s"} in the request; one refused URI refuses them all; paths are left out)`
}

/** In seconds: how long a client is kept after it registers, and after each completed sign-in or refresh. */
export type ClientLifetimes = { readonly claimed: number; readonly unclaimed: number }

/**
 * A new client is kept for `lifetimes.unclaimed`, and each completed sign-in or refresh keeps it
 * for `lifetimes.claimed` from then. So registrations nobody signs in with lapse quickly, and
 * open registration can't fill the store with them.
 */
export const createClientRegistry = (
  records: Records,
  patterns: ReadonlyArray<RedirectPattern>,
  lifetimes: ClientLifetimes,
  logger: Pick<Logger, "warn">,
  documents: Option<ReturnType<typeof createClientDocuments>> = Option.none(),
) => {
  /** The documents, when `clientId` is the URL of one and the server takes them. */
  const documentsFor = (clientId: string) => documents.filter(() => namesDocument(clientId))

  const register = async (input: unknown): Promise<Either<OAuthError, RegistrationResponse>> => {
    const parsed = registrationSchema.safeParse(input)
    if (!parsed.success) {
      const uris: unknown =
        typeof input === "object" && input !== null ? Reflect.get(input, "redirect_uris") : undefined
      const missingUris = !Array.isArray(uris) || uris.length === 0
      return Left(
        OAuthError.invalidMetadata(
          missingUris ? "redirect_uris must list at least one URI." : "The client metadata is not valid.",
        ),
      )
    }
    const request = parsed.data
    const refused = request.redirect_uris.filter((uri) => !isAllowedRedirectUri(uri, patterns))
    if (refused.length > 0) {
      logger.warn(refusalWarning(refused, request))
      return Left(OAuthError.redirectUriNotAllowed(refused[0] ?? ""))
    }

    const client: RegisteredClient = {
      callbackUrl: request.redirect_uris[0] ?? "",
      clientId: randomHex(16),
      clientSecret: randomToken(32),
      metadata: {
        client_name: request.client_name,
        client_uri: request.client_uri,
        contacts: request.contacts,
        jwks: request.jwks,
        jwks_uri: request.jwks_uri,
        logo_uri: request.logo_uri,
        policy_uri: request.policy_uri,
        scope: request.scope,
        software_id: request.software_id,
        software_version: request.software_version,
        tos_uri: request.tos_uri,
      },
      redirectUris: request.redirect_uris,
      registeredAt: new Date(),
    }
    await records.clients.save(client, lifetimes.unclaimed)

    return Right({
      ...request,
      client_id: client.clientId,
      client_id_issued_at: Math.floor(client.registeredAt.getTime() / 1000),
      client_secret: client.clientSecret ?? "",
      // The secret never expires (RFC 7591 §3.2.1).
      client_secret_expires_at: 0,
      grant_types: request.grant_types ?? ["authorization_code", "refresh_token"],
      response_types: request.response_types ?? ["code"],
      // A registered client's keys are never fetched, so it can't have the method that needs them.
      token_endpoint_auth_method:
        request.token_endpoint_auth_method === "private_key_jwt"
          ? "none"
          : (request.token_endpoint_auth_method ?? "client_secret_basic"),
    })
  }

  /**
   * Keep the client for `lifetimes.claimed` from now, after a completed sign-in or refresh. Nothing when it
   * is gone, or known by a document: how long that is kept is up to its own cache rules.
   */
  const use = async (clientId: string): Promise<void> => {
    if (documentsFor(clientId).isSome()) return
    const client = await records.clients.find(clientId)
    await client.fold(
      () => Promise.resolve(),
      (found) => records.clients.save(found, lifetimes.claimed),
    )
  }

  const find = (clientId: string): Promise<Either<OAuthError, RegisteredClient>> =>
    documentsFor(clientId).foldAsync(
      async () => (await records.clients.find(clientId)).toEither(OAuthError.unknownClient(clientId)),
      async (known) => (await known.find(clientId)).map(clientFrom),
    )

  return {
    /** Whether the server's patterns allow `uri` now: a client registered under looser ones may not use it. */
    allows: (uri: string): boolean => isAllowedRedirectUri(uri, patterns),
    find,
    /** The document of a client known by one, or none for any other client. */
    documentOf: (clientId: string): Promise<Option<Either<OAuthError, ClientDocument>>> =>
      documentsFor(clientId).foldAsync(
        () => Promise.resolve(Option.none<Either<OAuthError, ClientDocument>>()),
        async (known) => Option(await known.find(clientId)),
      ),
    /** Whether `clientId` is the URL of a document, and the server takes them. */
    hasDocument: (clientId: string): boolean => documentsFor(clientId).isSome(),
    /** Whether `client` registered `uri`, or lists it in its document. */
    lists: (client: RegisteredClient, uri: string): boolean =>
      client.redirectUris.includes(uri) ||
      (documentsFor(client.clientId).isSome() &&
        client.redirectUris.some((registered) => isLoopbackTwin(registered, uri))),
    /** Why a client known by a document is refused whatever the document says, if it is. Fetches nothing. */
    refusal: (clientId: string): Option<OAuthError> =>
      documentsFor(clientId).flatMap((known) => known.refusal(clientId)),
    /** How `document`'s client proves who it is here. Always some for a document `documentOf` gave. */
    methodOf: (document: ClientDocument) => documents.flatMap((known) => known.methodOf(document.authMethods)),
    register,
    use,
  }
}

export type ClientRegistry = ReturnType<typeof createClientRegistry>
