// The token endpoint (RFC 6749 §3.2, §4.1.3, §6), and what the server's tokens stand for.
//
// Clients never see the provider's tokens. The server issues its own JWT pair and keeps the
// provider's tokens in the store: each JWT's `jti` maps to a key under which they live.
// Authorization codes and refresh tokens are single-use, claimed with the store's atomic
// `take`; a refresh that fails puts its token back, so the client can retry it, unless it
// failed because `acceptSignIn` now refuses the account. An `acceptSignIn` that fails refuses nothing:
// the token goes back, with the provider's newest refresh token behind it.
//
// A refresh that succeeds keeps its answer for `refreshRetryWindow` (a minute) under the token it
// used up. A client whose connection dropped before the answer arrived still holds only that
// token; sent again within the window, it gets the same answer instead of `invalid_grant` and a lost sign-in.
// Measured in workerd: the Worker finished the refresh after the client hung up, so the answer
// was what got lost (#120). Cloudflare may cancel the work instead, so `http.ts` also hands the
// token request to `ctx.waitUntil`, and the refresh finishes to keep its answer.
//
// With `widenScopesOnRefresh`, a refresh asks the provider for the server's whole list when the grant
// lacks some of it, so scopes added to the list reach people already signed in. Only the server
// widens: a client that names a scope is still held to its grant.
//
// `revokeUser` records when a user's sign-ins were revoked, by the id token claim that names them.
// No index of a user's grants is needed: every use of a token compares when its upstream tokens
// were issued with that moment. A new sign-in is issued later, so it passes.
import type { Either } from "functype"
import { Left, Option, Right, Try } from "functype"

import type { SignInCheck } from "./acceptance.js"
import type { ClaimsOutcome, ClaimsSource } from "./accessClaims.js"
import { createSteps, type Run, within } from "./budget.js"
import { idTokenClaims } from "./claims.js"
import type { ClientAssertion, ClientAuthentication } from "./clientAuthentication.js"
import type { ClientRegistry } from "./clients.js"
import { OAuthError as Errors, type OAuthError } from "./errors.js"
import { type AssertionGrant, JWT_BEARER } from "./identityAssertions.js"
import { type JwtSigner, type TokenUse, usableAs } from "./jwt.js"
import { verifiesChallenge } from "./pkce.js"
import {
  type AuthorizationCode,
  type ClientDocument,
  type Records,
  secondsUntil,
  type TokenGrant,
  type UpstreamTokens,
} from "./records.js"
import type { Resources } from "./resources.js"
import { holdsScope, isAlwaysKept, narrowScope, type ScopeKey, splitScope } from "./scopes.js"
import { randomToken } from "./secrets.js"
import type { Upstream } from "./upstream.js"

export type TokenRequest = {
  /** For the JWT bearer grant: the identity assertion. */
  assertion?: string
  /** The request's `client_assertion` and its type, when it has one. */
  clientAssertion?: ClientAssertion
  clientId: string
  code?: string
  codeVerifier?: string
  grantType: string
  /** Whether the request carries a client secret. */
  hasSecret?: boolean
  refreshToken?: string
  /** Every `resource` (RFC 8707) the request named. */
  resource?: ReadonlyArray<string>
  scope?: string
}

export type TokenResponse = {
  access_token: string
  expires_in: number
  refresh_token?: string
  scope: string
  token_type: "Bearer"
}

/** A signed-in client and the one server its tokens are for. */
type Holder = {
  readonly audience: string
  readonly clientId: string
  /** Whether the client proved who it is with its own key. Its refresh token then says so (`PROVED`). */
  readonly proved: boolean
}

/**
 * On a refresh token whose client proved who it is. Such a token is no use without the proof, even once the
 * options that let this server read the client's document are gone.
 */
const PROVED = { client_auth: "private_key_jwt" } as const

export type GrantSettings = {
  /** The caller's `acceptSignIn`, if there is one. Asked again on every refresh. */
  acceptSignIn: Option<SignInCheck>
  /** The longest an access token lasts, whatever the provider says of its own. */
  accessTokenMax: Option<number>
  allowPlainPkce: boolean
  /** For upstream tokens that came without an `expires_in`. */
  defaultAccessTokenLifetime: number
  /** The `aud` of a sign-in that named no resource. */
  issuer: string
  /** Seconds a used refresh token still gets its refresh's answer; 0 keeps none. */
  refreshRetryWindow: number
  /** For upstream refresh tokens that came without a `refresh_expires_in`. */
  refreshTokenLifetime: number
  /** The server's scopes: the openid and offline_access a refresh may ask for again, and the list it widens to. */
  scopes: ReadonlyArray<string>
  /** How the provider's spelling of a scope compares with the server's and a client's. */
  scopeKey: ScopeKey
  /** The id token claim that names a user to `revokeUser`. */
  subjectClaim: string
  /** Ask for all of `scopes` on a refresh whose grant lacks some, and fall back to the grant if refused. */
  widenScopesOnRefresh: boolean
}

/** Claude waits 10 seconds for an answer, so the whole exchange, `accessTokenClaims` included, gets less. */
const EXCHANGE_MS = 8_000

/**
 * In seconds: how long a refresh that never ended, as in a killed process, still reads as running. Longer than
 * two requests to the provider take, at 10 seconds each, with the caller's checks.
 */
const IN_FLIGHT = 60

/** How long a refused widening is not asked again: a day, so consent given later still lands. */
const DECLINED_WIDENING_TTL = 86_400

const NO_SUBJECT = "This sign-in doesn't say who signed in. Sign in again."

const REVOKED = "This sign-in was revoked. Sign in again."

/** Provider errors that say nothing about consent, so a refusal with one is not remembered. */
const TRANSIENT = ["server_error", "temporarily_unavailable"]

const hasCredentials = (request: TokenRequest): boolean =>
  request.hasSecret === true || request.clientAssertion !== undefined

const NO_CREDENTIALS = Errors.clientNotAuthenticated("The client does not authenticate here, so send no credentials.")

type GrantedClaims = Extract<ClaimsOutcome, { _tag: "Granted" }>

type ProviderRejected = Extract<OAuthError, { _tag: "ProviderRejected" }>

export const createGrants = (
  settings: GrantSettings,
  records: Records,
  clients: ClientRegistry,
  upstream: Upstream,
  signer: JwtSigner,
  resources: Resources,
  claimsFor: ClaimsSource,
  /** With `identityAssertions` set: the JWT bearer grant, and how its clients prove who they are. */
  assertions: Option<{ readonly authentication: ClientAuthentication; readonly grant: AssertionGrant }>,
  logger: { error: (...args: unknown[]) => void; warn: (...args: unknown[]) => void },
) => {
  const accessLifetime = (tokens: UpstreamTokens): number => {
    const lifetime = tokens.expiresIn > 0 ? tokens.expiresIn : settings.defaultAccessTokenLifetime
    return settings.accessTokenMax.fold(
      () => lifetime,
      (max) => Math.min(lifetime, max),
    )
  }

  const refreshLifetime = (tokens: UpstreamTokens): Option<number> =>
    Option(tokens.refreshToken).map(() => tokens.refreshExpiresIn ?? settings.refreshTokenLifetime)

  /** Keep the upstream tokens as long as any token standing for them can still be used. */
  const keepUpstream = (key: string, tokens: UpstreamTokens): Promise<void> =>
    records.upstream.save(
      key,
      tokens,
      Math.max(
        accessLifetime(tokens),
        refreshLifetime(tokens).getOrElse(() => 0),
        1,
      ),
    )

  const grantFor = async (
    { audience, clientId, proved }: Holder,
    tokens: UpstreamTokens,
    key: string,
    lifetime: number,
    extra: Option<Record<string, unknown>>,
    use: TokenUse,
  ) => {
    const issued = await signer.issue({
      audience,
      clientId,
      extraClaims:
        use === "refresh"
          ? // Set either way, so a claim copied from the provider under this name can't stand in for it.
            { ...extra.getOrElse(() => ({})), client_auth: proved ? PROVED.client_auth : undefined }
          : extra.orUndefined(),
      lifetime,
      scope: tokens.scope,
      use,
    })
    const grant: TokenGrant = {
      clientId,
      createdAt: new Date(),
      expiresAt: new Date(Date.now() + lifetime * 1000),
      jti: issued.jti,
      scope: tokens.scope,
      upstreamTokenKey: key,
    }
    await records.grants.save(grant, lifetime)
    return issued.token
  }

  /** An access token, and a refresh token when the provider gave one, both standing for `key` and for one server. */
  const issuePair = async (
    holder: Holder,
    tokens: UpstreamTokens,
    key: string,
    claims: GrantedClaims,
  ): Promise<TokenResponse> => {
    const lifetime = accessLifetime(tokens)
    const accessToken = await grantFor(holder, tokens, key, lifetime, claims.access, "access")
    const refresh = await refreshLifetime(tokens).fold(
      () => Promise.resolve(Option.none<string>()),
      async (seconds) => Option(await grantFor(holder, tokens, key, seconds, claims.refresh, "refresh")),
    )
    return {
      access_token: accessToken,
      expires_in: lifetime,
      ...refresh.fold(
        () => ({}),
        (token) => ({ refresh_token: token }),
      ),
      scope: tokens.scope.join(" "),
      token_type: "Bearer",
    }
  }

  /** A completed sign-in or refresh keeps the client longer. Failing to save it never fails either. */
  const keepClient = (clientId: string): Promise<void> =>
    clients.use(clientId).then(
      () => undefined,
      (error: unknown) =>
        logger.error(
          "[somamcp/oauth] could not keep a client after issuing it tokens. It keeps the lifetime it had, so a client on its first sign-in can lapse within a day, until a refresh succeeds:",
          error,
        ),
    )

  /** Who the tokens for a code are for. A code for a resource since taken off the list issues none. */
  const audienceOf = (issued: AuthorizationCode, request: TokenRequest): Either<OAuthError, string> => {
    const granted = issued.resource ?? settings.issuer
    return resources.known(granted)
      ? resources.forGrant(granted, request.resource ?? [])
      : Left(Errors.invalidGrant("This server no longer issues tokens for that resource."))
  }

  /** Why `request` may not redeem `issued`, checked before the code is spent. */
  const redeemProblem = async (issued: AuthorizationCode, request: TokenRequest): Promise<Option<OAuthError>> => {
    if (issued.clientId !== request.clientId)
      return Option(Errors.invalidGrant("The authorization code was issued to another client."))
    if (issued.codeChallenge === "")
      return Option(Errors.invalidGrant("The authorization code was issued without PKCE."))
    const verifier = request.codeVerifier ?? ""
    if (verifier === "") return Option(Errors.invalidRequest("The request needs a code_verifier."))
    if (issued.codeChallengeMethod === "plain" && !settings.allowPlainPkce)
      return Option(Errors.invalidGrant('The code was issued for PKCE "plain", which is no longer allowed.'))
    if (!(await verifiesChallenge(verifier, issued.codeChallenge, issued.codeChallengeMethod)))
      return Option(Errors.invalidGrant("The code_verifier does not match the code_challenge."))
    return audienceOf(issued, request).fold(
      (problem) => Option(problem),
      () => Option.none<OAuthError>(),
    )
  }

  const invalidCode = (): OAuthError => Errors.invalidGrant("The authorization code is invalid or has expired.")
  const usedCode = (): OAuthError => Errors.invalidGrant("The authorization code was already used.")

  /**
   * A code is checked where it lies and spent only by a request that passes, so a client that
   * sees someone else's code, or guesses at its verifier, can't burn it. Of redemptions that
   * pass at once, the store's `take` picks one. Another is told the code was used, or, if it
   * lands between the winner's `take` and the spent marker, that it is invalid.
   */
  const redeemCode = async (request: TokenRequest): Promise<Either<OAuthError, TokenResponse>> => {
    if (request.clientId === "") return Left(Errors.unknownClient(request.clientId))
    return (await authenticate(request.clientId, request)).foldAsync<Either<OAuthError, TokenResponse>>(
      (problem) => Left(problem),
      async (document) =>
        // A document was just looked up; any other client is still to be found.
        (
          await document.foldAsync<Either<OAuthError, unknown>>(
            () => clients.find(request.clientId),
            (found) => Right(found),
          )
        ).foldAsync<Either<OAuthError, TokenResponse>>(
          (unknown) => Left(unknown),
          () => redeemKnown(request),
        ),
    )
  }

  /**
   * Checks that a request is from `clientId`, as that client's document says it proves it (CIMD §5), and gives
   * the document. A client whose document settles on `none` must send no credentials. Any other client gets
   * none: a registered one may send the secret it was given, which this server doesn't check, as PKCE
   * binds its code.
   */
  const authenticate = async (
    clientId: string,
    request: TokenRequest,
  ): Promise<Either<OAuthError, Option<ClientDocument>>> => {
    const proved = async (document: ClientDocument): Promise<Either<OAuthError, Option<ClientDocument>>> => {
      const method = clients.methodOf(document)
      if (method.isNone())
        return Left(Errors.clientNotAuthenticated("The client offers no authentication method this server supports."))
      if (method.contains("none")) return hasCredentials(request) ? Left(NO_CREDENTIALS) : Right(Option(document))
      if (request.hasSecret === true)
        return Left(Errors.clientNotAuthenticated("Send a client_assertion, and no client secret."))
      return Option(request.clientAssertion)
        .flatMap((given) => assertions.map(({ authentication }) => ({ authentication, given })))
        .foldAsync<Either<OAuthError, Option<ClientDocument>>>(
          () => Left(Errors.clientNotAuthenticated("The client must authenticate with private_key_jwt.")),
          async ({ authentication, given }) =>
            (await authentication.authenticate(document, given)).map(() => Option(document)),
        )
    }
    return (await clients.documentOf(clientId)).foldAsync<Either<OAuthError, Option<ClientDocument>>>(
      () => Right(Option.none()),
      (found) => found.foldAsync<Either<OAuthError, Option<ClientDocument>>>((problem) => Left(problem), proved),
    )
  }

  /**
   * Whether a request that `authenticate` let through proved its client with a key. A client with a document
   * may send a `client_assertion` only when it must, and it has been checked by now; any other client's is ignored.
   */
  const provedBy = (clientId: string, request: TokenRequest): boolean =>
    request.clientAssertion !== undefined && clients.hasDocument(clientId)

  /** The JWT bearer grant, for a client that proved who it is with its own key, and no other. */
  const exchangeAssertion = async (
    grant: AssertionGrant,
    request: TokenRequest,
    run: Run,
  ): Promise<Either<OAuthError, TokenResponse>> =>
    (await authenticate(request.clientId, request)).foldAsync<Either<OAuthError, TokenResponse>>(
      (problem) => Left(problem),
      async (known) =>
        known
          .filter((document) => clients.methodOf(document).contains("private_key_jwt"))
          .foldAsync<Either<OAuthError, TokenResponse>>(
            () =>
              Left(
                Errors.clientNotAuthenticated(
                  "This grant is for a client with a metadata document that authenticates with private_key_jwt.",
                ),
              ),
            (document) => grant.exchange(request, document, run),
          ),
    )

  const redeemKnown = async (request: TokenRequest): Promise<Either<OAuthError, TokenResponse>> => {
    const code = request.code ?? ""
    return (await records.codes.peek(code)).foldAsync<Either<OAuthError, TokenResponse>>(
      () => Left(invalidCode()),
      async (seen) =>
        seen._tag === "Spent"
          ? Left(usedCode())
          : (await redeemProblem(seen.code, request)).foldAsync<Either<OAuthError, TokenResponse>>(
              () => authorizeCode(code, seen.code, request),
              (problem) => Left(problem),
            ),
    )
  }

  /**
   * Asks what the access token says about its user while the code is still there, so a failure to
   * answer doesn't cost the sign-in. A refusal spends the code: asking again wouldn't change it.
   */
  const authorizeCode = async (
    code: string,
    issued: AuthorizationCode,
    request: TokenRequest,
  ): Promise<Either<OAuthError, TokenResponse>> =>
    audienceOf(issued, request).foldAsync<Either<OAuthError, TokenResponse>>(
      (problem) => Left(problem),
      async (resource) =>
        (await claimsFor({ clientId: issued.clientId, resource, tokens: issued.upstreamTokens })).foldAsync<
          Either<OAuthError, TokenResponse>
        >(
          (failed) => Left(failed),
          async (outcome) => {
            if (outcome._tag === "Granted") return claimCode(code, request, outcome)
            if (outcome._tag === "Refused") {
              await records.codes.spend(code, issued.expiresAt)
              return Left(Errors.signInRefused(outcome.reason))
            }
            logger.error(
              "[somamcp/oauth] nothing was issued: an access token signed with accessTokenKeys needs a sub, and neither accessTokenClaims nor the id token gave one.",
            )
            return Left(Errors.signInUnchecked())
          },
        ),
    )

  /** Takes a code that passed its checks, and issues tokens for it if this caller won it. */
  const claimCode = async (
    code: string,
    request: TokenRequest,
    claims: GrantedClaims,
  ): Promise<Either<OAuthError, TokenResponse>> =>
    (await records.codes.redeem(code)).foldAsync<Either<OAuthError, TokenResponse>>(
      () => Left(invalidCode()),
      async (claimed) => {
        if (claimed._tag === "Spent") {
          await records.codes.respend(code, claimed.expiresAt)
          return Left(usedCode())
        }
        // A store that fails before the client has its tokens must not cost it the sign-in.
        return orUndo(
          () => spendCode(claimed.code, request, claims),
          () => records.codes.save(claimed.code),
          "an authorization code",
        )
      },
    )

  const spendCode = async (
    issued: AuthorizationCode,
    request: TokenRequest,
    claims: GrantedClaims,
  ): Promise<Either<OAuthError, TokenResponse>> => {
    // Written back whatever is answered next, so a second attempt is told the code was used.
    await records.codes.spend(issued.code, issued.expiresAt)
    // The last check, as on a refresh: a gateway that takes these tokens never asks this server again.
    if (await isRevoked(issued.upstreamTokens)) return Left(Errors.signInRefused(REVOKED))
    return audienceOf(issued, request).foldAsync<Either<OAuthError, TokenResponse>>(
      (problem) => Left(problem),
      async (audience) => Right(await issueFor(issued, audience, claims, provedBy(issued.clientId, request))),
    )
  }

  /** What `work` answers. When it rejects, `undo` puts back what it had used up, and the rejection goes on. */
  const orUndo = async <R>(work: () => Promise<R>, undo: () => Promise<void>, what: string): Promise<R> =>
    (await Try.fromPromise(work())).foldAsync(
      async (error) => {
        ;(await Try.fromPromise(undo())).fold(
          (failed) => logger.error(`[somamcp/oauth] could not put back ${what} after a failure:`, failed),
          () => undefined,
        )
        return Promise.reject(error)
      },
      (answer) => Promise.resolve(answer),
    )

  const issueFor = async (
    issued: AuthorizationCode,
    audience: string,
    claims: GrantedClaims,
    proved: boolean,
  ): Promise<TokenResponse> => {
    const key = randomToken()
    await keepUpstream(key, issued.upstreamTokens)
    const pair = await issuePair({ audience, clientId: issued.clientId, proved }, issued.upstreamTokens, key, claims)
    await keepClient(issued.clientId)
    return pair
  }

  /**
   * Why `acceptSignIn` refuses the account behind a refresh, judged on the newest id token, or that
   * it failed. A session signed in without one (no `openid` then) has nothing to judge, and is let
   * through: refusing it would sign out every user of a server that adds `openid` later.
   */
  const refusal = (
    { audience, clientId }: Omit<Holder, "proved">,
    tokens: UpstreamTokens,
  ): Promise<Either<OAuthError, Option<string>>> =>
    settings.acceptSignIn
      .flatMap((check) => Option(tokens.idToken).map((idToken) => ({ check, idToken })))
      .fold(
        () => Promise.resolve(Right<OAuthError, Option<string>>(Option.none())),
        ({ check, idToken }) => check(idToken, { clientId, resource: audience, tokens }),
      )

  const subjectOf = (tokens: UpstreamTokens): Option<string> =>
    Option(tokens.idToken)
      .map((idToken) => idTokenClaims(idToken)[settings.subjectClaim])
      .filter((subject): boolean => typeof subject === "string" && subject !== "")
      .map((subject) => subject as string)

  /** Whether these tokens were issued no later than a revocation of their user. A failing store fails the request. */
  const isRevoked = async (tokens: UpstreamTokens): Promise<boolean> =>
    subjectOf(tokens).fold(
      () => Promise.resolve(false),
      async (subject) =>
        (await records.revocations.find(subject)).exists((at) => tokens.issuedAt.getTime() <= at.getTime()),
    )

  const revokeUser = (subject: string): Promise<void> => records.revocations.save(subject, new Date())

  /** After a failed refresh: save the grant again under its original expiry, so retrying never extends it. */
  const restore = async (grant: TokenGrant): Promise<void> => {
    if (grant.expiresAt.getTime() <= Date.now()) return
    await records.grants.save(grant, secondsUntil(grant.expiresAt))
  }

  /** `widened`, unless the provider refused this sign-in that same list within the last day. */
  const worthAsking = async (key: string, widened: Option<string>): Promise<Option<string>> => {
    if (widened.isNone()) return widened
    const declined = await records.declinedWidenings.find(key).catch((error: unknown) => {
      logger.error("[somamcp/oauth] could not read a refused widening; asking anyway:", error)
      return Option.none<string>()
    })
    return widened.filter((wide) => declined.filter((list) => list === wide).isNone())
  }

  /** Saving it never fails the refresh: at worst the provider is asked again next time. */
  const rememberDeclined = (key: string, scope: string): Promise<void> =>
    records.declinedWidenings.save(key, scope, DECLINED_WIDENING_TTL).catch((error: unknown) => {
      logger.error("[somamcp/oauth] could not save a refused widening:", error)
    })

  /** Whether `tokens` answered a request for the server's whole list, rather than the grant's. */
  type Refreshed = { readonly tokens: UpstreamTokens; readonly wide: boolean }

  const narrowly = (result: Either<OAuthError, UpstreamTokens>): Either<OAuthError, Refreshed> =>
    result.map((tokens) => ({ tokens, wide: false }))

  /**
   * The provider's refresh, asking for `widened` first when there is one. A provider that refuses
   * it (Microsoft: AADSTS65001, no consent yet) is asked again with `scope`, as without widening,
   * and is not asked for that list again for this sign-in for a day.
   */
  const refreshUpstream = async (
    key: string,
    refreshToken: string,
    scope: Option<string>,
    widened: Option<string>,
  ): Promise<Either<OAuthError, Refreshed>> => {
    const asked = await worthAsking(key, widened)
    if (asked.isNone()) return narrowly(await upstream.refresh(refreshToken, scope))
    const wide = await upstream.refresh(refreshToken, asked)
    const declined = wide.fold(
      (error) =>
        error._tag === "ProviderRejected" ? Option<ProviderRejected>(error) : Option.none<ProviderRejected>(),
      () => Option.none<ProviderRejected>(),
    )
    return declined.foldAsync(
      () => wide.map((tokens) => ({ tokens, wide: true })),
      async (refusal) => narrowly(await narrowAfter(refusal, key, asked, refreshToken, scope)),
    )
  }

  /** Logs a provider's refusal of the server's scopes, remembers it unless transient, and refreshes with the grant's. */
  const narrowAfter = async (
    refusal: ProviderRejected,
    key: string,
    asked: Option<string>,
    refreshToken: string,
    scope: Option<string>,
  ): Promise<Either<OAuthError, UpstreamTokens>> => {
    const transient = TRANSIENT.includes(refusal.code)
    logger.warn(
      `[somamcp/oauth] the provider refused the server's scopes on a refresh (${refusal.code}: ${refusal.description.getOrElse(() => "no description")}); asked for the grant's${transient ? "" : ", and will not widen this sign-in again for a day"}.`,
    )
    if (!transient)
      await rememberDeclined(
        key,
        asked.getOrElse(() => ""),
      )
    return upstream.refresh(refreshToken, scope)
  }

  const rotate = async (
    grant: TokenGrant,
    holder: Holder,
    scope: Option<string>,
    widened: Option<string>,
  ): Promise<Either<OAuthError, TokenResponse>> => {
    return (await records.upstream.find(grant.upstreamTokenKey)).foldAsync<Either<OAuthError, TokenResponse>>(
      () => Left(Errors.invalidGrant("The sign-in behind this refresh token has expired.")),
      (current) => rotateFrom(grant, holder, current, scope, widened),
    )
  }

  const rotateFrom = async (
    grant: TokenGrant,
    holder: Holder,
    current: UpstreamTokens,
    scope: Option<string>,
    widened: Option<string>,
  ): Promise<Either<OAuthError, TokenResponse>> => {
    if (await isRevoked(current)) return Left(Errors.signInRefused(REVOKED))
    const upstreamRefresh = Option(current.refreshToken)
    if (upstreamRefresh.isNone()) return Left(Errors.invalidGrant("The provider issued no refresh token."))
    const refreshed = await refreshUpstream(
      grant.upstreamTokenKey,
      upstreamRefresh.getOrElse(() => ""),
      scope,
      widened,
    )
    return refreshed.fold(
      (error) => Promise.resolve(Left<OAuthError, TokenResponse>(error)),
      async ({ tokens: fresh, wide }) => {
        // A provider that leaves scope or the id token out of a refresh keeps what it granted.
        const tokens = {
          ...fresh,
          idToken: Option(fresh.idToken)
            .filter((idToken) => idToken !== "")
            .orElse(() => Option(current.idToken).filter((idToken) => idToken !== ""))
            .orUndefined(),
          scope: fresh.scope.length > 0 ? fresh.scope : current.scope,
        }
        // The provider may have retired the old refresh token, so a failure from here on keeps the new one.
        return orUndo(
          () => issueRefreshed(grant, holder, current, { tokens, wide }),
          () => keepRotated(grant.upstreamTokenKey, current, tokens),
          "the provider's new refresh token",
        )
      },
    )
  }

  /** After the provider answered: the caller's checks, and then the tokens. */
  const issueRefreshed = async (
    grant: TokenGrant,
    holder: Holder,
    current: UpstreamTokens,
    { tokens, wide }: Refreshed,
  ): Promise<Either<OAuthError, TokenResponse>> => {
    return (await refusal(holder, tokens)).foldAsync<Either<OAuthError, TokenResponse>>(
      async (failed) => {
        await keepRotated(grant.upstreamTokenKey, current, tokens)
        return Left(failed)
      },
      (refused) =>
        refused.foldAsync<Either<OAuthError, TokenResponse>>(
          async () =>
            (await claimsFor({ clientId: grant.clientId, resource: holder.audience, tokens })).foldAsync<
              Either<OAuthError, TokenResponse>
            >(
              async (failed) => {
                await keepRotated(grant.upstreamTokenKey, current, tokens)
                return Left(failed)
              },
              async (outcome) => {
                if (outcome._tag === "Refused") return Left(Errors.signInRefused(outcome.reason))
                // Ends the session: no later refresh of it could name the user either.
                if (outcome._tag === "NoSubject") return Left(Errors.signInRefused(NO_SUBJECT))
                // Again, on the tokens this refresh started from: a revocation while the provider, or
                // one of the caller's checks, answered must not be outrun by the newer issue time of
                // what the provider answered with.
                if (await isRevoked(current)) return Left(Errors.signInRefused(REVOKED))
                await keepUpstream(grant.upstreamTokenKey, tokens)
                // Only once the widened tokens are kept: a refresh refused or failed above widened nothing.
                if (wide) logWidened(grant.scope, tokens.scope)
                return Right(await issuePair(holder, tokens, grant.upstreamTokenKey, outcome))
              },
            ),
          (reason) => Left(Errors.signInRefused(reason)),
        ),
    )
  }

  /**
   * After `acceptSignIn` or `accessTokenClaims` failed: keeps the provider's new refresh token and
   * nothing else it sent. The old one is dead at a provider that rotates them, so without this the
   * client's retry would fail; the rest wasn't checked, so no session sees it.
   */
  const keepRotated = (key: string, current: UpstreamTokens, fresh: UpstreamTokens): Promise<void> =>
    keepUpstream(key, { ...current, refreshExpiresIn: fresh.refreshExpiresIn, refreshToken: fresh.refreshToken })

  /**
   * Logs a widened refresh that came back with scopes the grant lacked. Without it, a widened
   * sign-in shows only in how tools behave. A provider that grants nothing new logs nothing, so
   * one that keeps answering narrowly stays quiet.
   */
  const logWidened = (before: ReadonlyArray<string>, after: ReadonlyArray<string>): void => {
    const gained = after.filter((scope) => !holdsScope(before, scope, settings.scopeKey))
    if (gained.length === 0) return
    logger.warn(
      `[somamcp/oauth] a refresh widened a sign-in to the server's scopes: it gained ${gained.join(" ")}, and now holds ${after.join(" ")}.`,
    )
  }

  /** What a refresh may ask for: the grant's scope, plus openid and offline_access from the server's list. */
  const refreshCap = (granted: ReadonlyArray<string>): ReadonlyArray<string> => [
    ...granted,
    ...settings.scopes.filter((scope) => isAlwaysKept(scope) && !holdsScope(granted, scope, settings.scopeKey)),
  ]

  /**
   * With `widenScopesOnRefresh`, the server's whole list, when the grant lacks any of it other than
   * openid and offline_access (providers often leave those out of what they report granted).
   */
  const widenedScope = (granted: ReadonlyArray<string>): Option<string> =>
    Option(settings.scopes)
      .filter(() => settings.widenScopesOnRefresh)
      .filter((scopes) =>
        scopes.some((scope) => !isAlwaysKept(scope) && !holdsScope(granted, scope, settings.scopeKey)),
      )
      .map((scopes) => scopes.join(" "))

  /** Whether a refresh that failed this way may be tried again with the same token. */
  const retryable = (error: OAuthError): boolean => error._tag !== "SignInRefused"

  /**
   * Whether the request may use a refresh token issued to `clientId`, as `authenticate` checks it. Its document
   * is read only when the answer can turn on it, so without `identityAssertions` a public client's refresh
   * asks nothing of the client's host.
   */
  const mayRefresh = async (
    clientId: string,
    proved: boolean,
    request: TokenRequest,
  ): Promise<Either<OAuthError, void>> => {
    if (!proved && assertions.isNone())
      return clients
        .refusal(clientId)
        .orElse(() => Option(NO_CREDENTIALS).filter(() => hasCredentials(request) && clients.hasDocument(clientId)))
        .fold<Either<OAuthError, void>>(
          () => Right(undefined),
          (problem) => Left(problem),
        )
    return (await authenticate(clientId, request)).flatMap(() =>
      // Let through without a proof: the document, or this server, no longer asks for one, or can't be asked.
      proved && !provedBy(clientId, request)
        ? Left(Errors.clientNotAuthenticated("This server can no longer check who this client is. Sign in again."))
        : Right(undefined),
    )
  }

  const refresh = async (request: TokenRequest): Promise<Either<OAuthError, TokenResponse>> => {
    return (await signer.verify(request.refreshToken ?? ""))
      .filterOrElse(usableAs("refresh"), () => "an access token")
      .foldAsync<Either<OAuthError, TokenResponse>>(
        () => Left(Errors.invalidGrant("The refresh token is invalid or has expired.")),
        // The token is signed, so its `aud` says which server the sign-in is for. Checked before
        // the token is taken, so a request that names another server spends nothing.
        // So does the client it was issued to, whatever client the request names: that one must prove who it is.
        async ({ aud, client_auth, client_id, jti }) =>
          (await mayRefresh(client_id, client_auth === PROVED.client_auth, request)).foldAsync<
            Either<OAuthError, TokenResponse>
          >(
            // Nothing is spent: a client put back on the list, or whose document is back, can go on.
            (problem) => Left(problem),
            () => refreshFor(aud, jti, request),
          ),
      )
  }

  const refreshFor = (aud: string, jti: string, request: TokenRequest): Promise<Either<OAuthError, TokenResponse>> =>
    resources.forGrant(aud, request.resource ?? []).foldAsync<Either<OAuthError, TokenResponse>>(
      (problem) => refuseTarget(jti, problem, request),
      (audience) => claimRefresh(jti, audience, request),
    )

  const usedRefresh = (): OAuthError => Errors.invalidGrant("The refresh token was already used or has expired.")

  /** Why a refresh token that isn't there can't be used: a refresh with it is still running, or it is spent. */
  const missing = async (jti: string, request: TokenRequest): Promise<OAuthError> =>
    (await records.refreshing.find(jti))
      .filter(({ clientId, state }) => state === "running" && isFrom(clientId, request))
      .fold(
        () => usedRefresh(),
        () => Errors.refreshInFlight(),
      )

  /** A request may leave its client out. */
  const isFrom = (clientId: string, request: TokenRequest): boolean =>
    request.clientId === "" || request.clientId === clientId

  /** A live refresh token is told its resource is wrong; any other, why it can't be used, whatever it names. */
  const refuseTarget = async (
    jti: string,
    problem: OAuthError,
    request: TokenRequest,
  ): Promise<Either<OAuthError, TokenResponse>> =>
    (await records.grants.find(jti)).foldAsync<Either<OAuthError, TokenResponse>>(
      async () => Left(await missing(jti, request)),
      () => Promise.resolve(Left(problem)),
    )

  /**
   * Of several requests with one refresh token, the store's `take` picks one. It is noted as in use before it is
   * taken, so a request that finds it gone can tell a refresh still running from one that is done.
   */
  const claimRefresh = async (
    jti: string,
    audience: string,
    request: TokenRequest,
  ): Promise<Either<OAuthError, TokenResponse>> =>
    (await records.grants.find(jti)).foldAsync<Either<OAuthError, TokenResponse>>(
      () => answerAgain(jti, request),
      async (live) => {
        if (!isFrom(live.clientId, request))
          return Left(Errors.invalidGrant("The refresh token was issued to another client."))
        const noted = await proposeRunning(live)
        return (await records.grants.take(jti)).foldAsync<Either<OAuthError, TokenResponse>>(
          () => answerAgain(jti, request),
          async (grant) => {
            // Left by an earlier refresh that failed, the note could lapse before this one is done.
            if (!noted) await noteRunning(grant)
            return refreshGrant(grant, audience, request)
          },
        )
      },
    )

  /** No note fails a refresh: at worst a request sent again meanwhile is told the wrong one of the two. */
  const unnoted = (error: unknown): void =>
    logger.error("[somamcp/oauth] could not note how a refresh stands, for a request sent again:", error)

  const proposeRunning = ({ clientId, jti }: TokenGrant): Promise<boolean> =>
    records.refreshing.propose(jti, clientId, IN_FLIGHT).catch((error: unknown) => {
      unnoted(error)
      return false
    })

  const noteRunning = ({ clientId, jti }: TokenGrant): Promise<void> =>
    records.refreshing.start(jti, clientId, IN_FLIGHT).catch(unnoted)

  /**
   * For a refresh token that is spent, once any answer is kept. Not for one that was put back: a request that
   * found it gone may be about to ask why.
   */
  const noteDone = ({ clientId, jti }: TokenGrant): Promise<void> =>
    records.refreshing.end(jti, clientId, IN_FLIGHT).catch(unnoted)

  /**
   * A used refresh token sent again within the window: the same answer, to the same client, while
   * its access token still resolves, so a revocation since then is not undone. A refresh still in
   * flight has no answer yet, so a repeat during it is told to try again, and the provider is asked once.
   * `refresh` has checked the `resource` by now, against the used token's own `aud`.
   */
  const answerAgain = async (jti: string, request: TokenRequest): Promise<Either<OAuthError, TokenResponse>> => {
    // Before the answer: a refresh that ends in between has kept its answer by then.
    const why = await missing(jti, request)
    const answer = (await records.refreshed.find(jti)).filter((a) => isFrom(a.clientId, request))
    return answer.foldAsync<Either<OAuthError, TokenResponse>>(
      () => Left(why),
      async (a) =>
        (await tokensBehind(a.response.access_token, resources.known)).fold(
          () => Left<OAuthError, TokenResponse>(usedRefresh()),
          () => Right<OAuthError, TokenResponse>(a.response),
        ),
    )
  }

  /** Saving it never fails the refresh: at worst a client that missed the answer signs in again. */
  const keepAnswer = (jti: string, clientId: string, response: TokenResponse): Promise<void> =>
    settings.refreshRetryWindow === 0
      ? Promise.resolve()
      : records.refreshed.save(jti, { clientId, response }, settings.refreshRetryWindow).catch((error: unknown) => {
          logger.error("[somamcp/oauth] could not keep a refresh's answer for a client that misses it:", error)
        })

  /** Refreshes a grant this caller took, putting it back when the refresh fails in a way that may be retried. */
  const refreshGrant = async (
    grant: TokenGrant,
    audience: string,
    request: TokenRequest,
  ): Promise<Either<OAuthError, TokenResponse>> => {
    const putBack = (): Promise<void> =>
      restore(grant).catch((error: unknown) => {
        logger.error("[somamcp/oauth] could not put back a refresh token after a failed refresh:", error)
      })
    const requested = Option(request.scope)
      .map(splitScope)
      .filter((scope) => scope.length > 0)
    const outcome = await Try.fromPromise(
      rotate(
        grant,
        { audience, clientId: grant.clientId, proved: provedBy(grant.clientId, request) },
        // RFC 6749 §6: never more than was granted. openid and offline_access may be asked again.
        // Compared by the provider's scopeKey, but what goes upstream is always the grant's own spelling.
        requested
          .flatMap((s) => narrowScope(s, refreshCap(grant.scope), settings.scopeKey))
          .map((scope) => scope.join(" ")),
        // Only a refresh that names no scope is widened: a client never adds to its grant.
        requested.fold(
          () => widenedScope(grant.scope),
          () => Option.none<string>(),
        ),
      ),
    )
    // A rejected rotate puts the grant back, then rejects with the same error.
    return outcome.foldAsync(
      (error) => putBack().then(() => Promise.reject(error)),
      async (result) => {
        await result.fold(
          (error) => (retryable(error) ? putBack() : noteDone(grant)),
          (response) =>
            Promise.all([
              keepAnswer(grant.jti, grant.clientId, response).then(() => noteDone(grant)),
              keepClient(grant.clientId),
            ]).then(() => {}),
        )
        return result
      },
    )
  }

  const token = async (request: TokenRequest): Promise<Either<OAuthError, TokenResponse>> => {
    // Before anything is spent: a key that can't sign would otherwise cost each sign-in its code.
    const unusable = await signer.problem()
    if (unusable.isSome()) {
      logger.error(
        `[somamcp/oauth] nothing was issued: the signing key in accessTokenKeys doesn't work: ${unusable.getOrElse(() => "")}.`,
      )
      return Left(Errors.stepFailed())
    }
    if (request.grantType === "authorization_code") return redeemCode(request)
    if (request.grantType === "refresh_token") return refresh(request)
    return assertions
      .filter(() => request.grantType === JWT_BEARER)
      .foldAsync<Either<OAuthError, TokenResponse>>(
        () => Left(Errors.unsupportedGrantType(request.grantType)),
        ({ grant }) => {
          const steps = createSteps("client authentication")
          return within(
            (signal) => exchangeAssertion(grant, request, { signal, steps }),
            EXCHANGE_MS,
            () => {
              logger.error(
                `[somamcp/oauth] an identity assertion took over ${EXCHANGE_MS / 1000} seconds, so it was given up. It was still in ${steps.toString()}.`,
              )
              return Errors.assertionUnchecked()
            },
          )
        },
      )
  }

  /** The upstream tokens behind one of the server's access tokens, if it is valid, current, and for an `aud` `accepts`. */
  const tokensBehind = async (bearer: string, accepts: (aud: string) => boolean): Promise<Option<UpstreamTokens>> => {
    const jti = (await signer.verify(bearer))
      .toOption()
      .filter(usableAs("access"))
      .filter((claims) => accepts(claims.aud))
      .map((claims) => claims.jti)
    if (jti.isNone()) return Option.none()
    const grant = await records.grants.find(jti.getOrElse(() => ""))
    const tokens = await grant.fold(
      () => Promise.resolve(Option.none<UpstreamTokens>()),
      (g) => records.upstream.find(g.upstreamTokenKey),
    )
    return tokens.flatMapAsync(async (current) => ((await isRevoked(current)) ? Option.none() : Option(current)))
  }

  /** The same, for a token that opens the MCP server at `at`, or this server when `at` is none. */
  const resolve = (bearer: string, at: Option<string> = Option.none()): Promise<Option<UpstreamTokens>> =>
    tokensBehind(bearer, (aud) => resources.opens(aud, at))

  return { resolve, revokeUser, token }
}
