// The JWT bearer grant (RFC 7523 §2.1) for identity assertions (ID-JAG): a client trades a signed statement
// of who its user is, from an issuer this server trusts, for an access token. Claude's auto-connect uses it.
// Opt-in, through `identityAssertions`.
//
// The client must prove who it is with `private_key_jwt` first (clientAuthentication.ts). The caller's
// `accessTokenClaims` hook is the only thing that decides who gets in: `acceptSignIn` needs an id token, and
// there is none here. No refresh token is issued, and no provider tokens stand behind the access token, so
// it is for a resource server that checks tokens by itself, against the JWKS.
import type { Either } from "functype"
import { Left, List, Option, Right, Try } from "functype"
import { decodeJwt, type JSONWebKeySet, type JWTPayload } from "jose"

import type { Logger } from "../types/server.js"
import type { AssertionClaimsSource } from "./accessClaims.js"
import { type Assertion, readKeySet, verifyAssertion } from "./assertions.js"
import type { Run } from "./budget.js"
import { OAuthError as Errors, type OAuthError } from "./errors.js"
import type { JwtSigner } from "./jwt.js"
import type { ClientDocument, Records } from "./records.js"
import type { RemoteCache } from "./remoteCache.js"
import type { Resources } from "./resources.js"
import { isAlwaysKept, type ScopeKey, splitScope } from "./scopes.js"

export const JWT_BEARER = "urn:ietf:params:oauth:grant-type:jwt-bearer"

/** ID-JAG §7.2: what the metadata says this server accepts. */
export const ID_JAG_PROFILE = "urn:ietf:params:oauth:grant-profile:id-jag"

const ASSERTION_TYPE = "oauth-id-jag+jwt"

/** In seconds. Claude sends a new assertion when the token expires. */
const LIFETIME = 3_600

/**
 * In seconds: how long a used assertion is remembered past the last moment it could pass. The hook runs between
 * the check and the record, so a copy that passed in time can come to be recorded up to 8 seconds after.
 */
const REMEMBERED_AFTER = 60

/** For each fetch of an issuer's documents. */
export const FETCH_MS = 2_000

/**
 * An issuer this server takes identity assertions from.
 *
 * - `issuer` — its `iss`, compared as an exact string: Claude's differ only in the path.
 * - `audTenant` — when an assertion carries `aud_tenant`, it must be this.
 * - `tenant` — the issuer's own `tenant` claim must be there and be this. Set it for an issuer that serves
 *   several tenants (ID-JAG §4.4.1).
 */
export type TrustedIssuer = {
  readonly audTenant?: string
  readonly issuer: string
  readonly tenant?: string
}

/**
 * - `trustedIssuers` — whose assertions to accept.
 * - `defaultResource` — the MCP server a token is for when neither the request nor the assertion picks one
 *   of several, as one of `resources`. With only one resource, it is that one.
 */
export type IdentityAssertions = {
  readonly defaultResource?: string
  readonly trustedIssuers: ReadonlyArray<TrustedIssuer>
}

const refuse = (reason: string): OAuthError => Errors.invalidGrant(`The assertion can't be accepted: ${reason}.`)

const isText = (value: unknown): value is string => typeof value === "string" && value !== ""

/** Where an issuer says its keys are: ID-JAG's discovery is OpenID's. */
const discoveryUrl = (issuer: string): string => `${issuer.replace(/\/$/, "")}/.well-known/openid-configuration`

const readDiscovery =
  (issuer: string) =>
  (body: unknown): Option<string> =>
    Option(body)
      .filter((value) => typeof value === "object" && !Array.isArray(value))
      .map((value) => value as Readonly<Record<string, unknown>>)
      .filter((document) => document.issuer === issuer)
      .flatMap((document) => Option(document.jwks_uri))
      .filter(isText)
      .map(String)
      .filter((uri) => Try(() => new URL(uri).protocol === "https:").getOrElse(() => false))

export type AssertionGrantSettings = IdentityAssertions & {
  /** This server's issuer: the one `aud` an assertion may name. */
  readonly issuer: string
  /** The server's `scopes`, the most a token may carry. */
  readonly scopes: ReadonlyArray<string>
  readonly scopeKey: ScopeKey
}

export type AssertionRequest = {
  readonly assertion?: string
  readonly resource?: ReadonlyArray<string>
  readonly scope?: string
}

export type AssertionToken = { access_token: string; expires_in: number; scope: string; token_type: "Bearer" }

export const createAssertionGrant = (
  settings: AssertionGrantSettings,
  deps: {
    readonly cache: RemoteCache
    readonly claimsFor: AssertionClaimsSource
    readonly lifetime: number
    readonly records: Records
    readonly resources: Resources
    readonly signer: JwtSigner
  },
  logger: Pick<Logger, "error" | "warn">,
) => {
  const trusted = List(settings.trustedIssuers)
  const { cache, claimsFor, records, resources, signer } = deps

  const keysOf =
    (issuer: string) =>
    async (again: boolean): Promise<Either<OAuthError, JSONWebKeySet>> =>
      (await cache.load(discoveryUrl(issuer), { again, read: readDiscovery(issuer), timeoutMs: FETCH_MS })).foldAsync<
        Either<OAuthError, JSONWebKeySet>
      >(
        (problem) => Left(problem),
        (jwksUri) => cache.load(jwksUri, { again, read: readKeySet, timeoutMs: FETCH_MS }),
      )

  /** The issuer the unverified claims name, if this server trusts it, before anything is fetched. */
  const trustedFor = (claims: JWTPayload): Either<OAuthError, TrustedIssuer> =>
    trusted
      .find((entry) => entry.issuer === claims.iss)
      .toEither(refuse("its iss is not an issuer this server trusts"))
      .filterOrElse(
        (entry) =>
          entry.audTenant === undefined || claims.aud_tenant === undefined || claims.aud_tenant === entry.audTenant,
        () => refuse("its aud_tenant is not this server's"),
      )
      .filterOrElse(
        (entry) => entry.tenant === undefined || claims.tenant === entry.tenant,
        () => refuse("its tenant is missing or not this server's"),
      )

  /** What only the verified claims can say. */
  const claimsProblem = ({ claims }: Assertion, clientId: string): Option<OAuthError> => {
    if (claims.client_id !== clientId) return Option(refuse("its client_id is not the client's"))
    // jose checks its type when there is one, and only ID-JAG requires it.
    if (claims.iat === undefined) return Option(refuse("it has no iat"))
    if (!isText(claims.sub)) return Option(refuse("it has no sub"))
    // A key-bound assertion, which this grant can't check the key of (ID-JAG §9.11).
    if ("cnf" in claims) return Option(refuse("it has a cnf, and this server can't check the key it names"))
    return Option.none()
  }

  /** What the token may carry: what the request, the assertion and the server's list all allow. */
  const grantedScope = (asked: Option<string>, claim: unknown): Either<OAuthError, ReadonlyArray<string>> => {
    if (claim !== undefined && typeof claim !== "string") return Left(refuse("its scope is not a string"))
    const named = (scope: Option<string>) =>
      scope
        .map(splitScope)
        .filter((list) => list.length > 0)
        .map((list) => List(list.map(settings.scopeKey)))
    const fromRequest = named(asked)
    const fromClaim = named(Option(claim))
    return Right(
      settings.scopes.filter(
        (scope) =>
          !isAlwaysKept(scope) &&
          !fromRequest.exists((list) => !list.contains(settings.scopeKey(scope))) &&
          !fromClaim.exists((list) => !list.contains(settings.scopeKey(scope))),
      ),
    )
  }

  /** The last check: an assertion that failed another one can still be used. */
  const useOnce = async (issuer: string, { deadUntil, jti }: Assertion): Promise<Option<OAuthError>> =>
    (
      await Try.fromPromise(
        records.usedAssertions.claim(
          { jti, kind: "identity", signer: issuer },
          new Date(deadUntil.getTime() + REMEMBERED_AFTER * 1000),
        ),
      )
    ).fold(
      (error) => {
        logger.error("[somamcp/oauth] could not record an assertion as used, so it was refused:", error)
        return Option(Errors.assertionUnchecked())
      },
      (isFirst) => (isFirst ? Option.none<OAuthError>() : Option(refuse("it was already used"))),
    )

  /** For an assertion this exchange used up after its client was told to try again. */
  const giveBack = async (issuer: string, { jti }: Assertion): Promise<Either<OAuthError, AssertionToken>> => {
    const released = await Try.fromPromise(records.usedAssertions.release({ jti, kind: "identity", signer: issuer }))
    released.fold(
      (error) => logger.warn("[somamcp/oauth] an assertion that got no token stays marked as used:", error),
      () => undefined,
    )
    return Left(Errors.assertionUnchecked())
  }

  const issue = async (
    claims: Readonly<Record<string, unknown>>,
    audience: string,
    clientId: string,
    scope: ReadonlyArray<string>,
  ): Promise<AssertionToken> => {
    const lifetime = Math.min(LIFETIME, deps.lifetime)
    const { token } = await signer.issue({
      audience,
      clientId,
      extraClaims: { ...claims },
      lifetime,
      scope,
      use: "access",
    })
    return { access_token: token, expires_in: lifetime, scope: scope.join(" "), token_type: "Bearer" }
  }

  /**
   * After the assertion checks out: whom the hook says it is for, then the token. The assertion is used up only
   * when a token is about to be issued, so a client told to try again can send the same one.
   */
  const answer = async (
    assertion: Assertion,
    issuer: string,
    client: ClientDocument,
    audience: string,
    scope: ReadonlyArray<string>,
    { signal, steps }: Run,
  ): Promise<Either<OAuthError, AssertionToken>> => {
    if (signal.aborted) return Left(Errors.assertionUnchecked())
    steps.enter("accessTokenClaims")
    return (
      await claimsFor({ claims: assertion.claims, clientId: client.clientId, issuer, resource: audience })
    ).foldAsync<Either<OAuthError, AssertionToken>>(
      (failed) => Left(failed),
      async (outcome) => {
        if (outcome._tag === "Refused") return Left(Errors.accessDenied(outcome.reason))
        if (outcome._tag === "NoSubject") {
          logger.error("[somamcp/oauth] nothing was issued: accessTokenClaims gave no sub for an identity assertion.")
          return Left(Errors.signInUnchecked())
        }
        if (signal.aborted) return Left(Errors.assertionUnchecked())
        steps.enter("recording the assertion as used")
        return (await useOnce(issuer, assertion)).foldAsync<Either<OAuthError, AssertionToken>>(
          async () => {
            // The time ran out while the store was writing.
            if (signal.aborted) return giveBack(issuer, assertion)
            steps.enter("signing the token")
            return Right(
              await issue(
                outcome.access.getOrElse(() => ({})),
                audience,
                client.clientId,
                scope,
              ),
            )
          },
          (spent) => Promise.resolve(Left(spent)),
        )
      },
    )
  }

  /** The token for `request`, from a client that has proved who it is. Tells `run` how far it has got. */
  const exchange = async (
    request: AssertionRequest,
    client: ClientDocument,
    run: Run,
  ): Promise<Either<OAuthError, AssertionToken>> => {
    run.steps.enter("checking the assertion with its issuer's keys")
    const token = request.assertion ?? ""
    if (token === "") return Left(Errors.invalidRequest("The request needs an assertion."))
    const unverified = Try(() => decodeJwt(token)).toOption()
    if (unverified.isNone()) return Left(refuse("it is not a JWT"))
    return trustedFor(unverified.getOrElse(() => ({}))).foldAsync<Either<OAuthError, AssertionToken>>(
      (problem) => Left(problem),
      async (entry) =>
        (
          await verifyAssertion(token, {
            audience: settings.issuer,
            issuer: entry.issuer,
            keys: keysOf(entry.issuer),
            refuse,
            types: [ASSERTION_TYPE],
          })
        ).foldAsync<Either<OAuthError, AssertionToken>>(
          (problem) => Left(problem),
          async (assertion) =>
            claimsProblem(assertion, client.clientId).foldAsync<Either<OAuthError, AssertionToken>>(
              async () =>
                resources
                  .forAssertion(assertion.claims.resource, request.resource ?? [], Option(settings.defaultResource))
                  .flatMap((audience) =>
                    grantedScope(Option(request.scope), assertion.claims.scope).map((scope) => ({ audience, scope })),
                  )
                  .foldAsync<Either<OAuthError, AssertionToken>>(
                    (problem) => Left(problem),
                    ({ audience, scope }) => answer(assertion, entry.issuer, client, audience, scope, run),
                  ),
              (problem) => Left(problem),
            ),
        ),
    )
  }

  return { exchange }
}

export type AssertionGrant = ReturnType<typeof createAssertionGrant>
