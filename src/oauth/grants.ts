// The token endpoint (RFC 6749 §3.2, §4.1.3, §6), and what the server's tokens stand for.
//
// Clients never see the provider's tokens. The server issues its own JWT pair and keeps the
// provider's tokens in the store: each JWT's `jti` maps to a key under which they live.
// Authorization codes and refresh tokens are single-use, claimed with the store's atomic
// `take`; a refresh that fails puts its token back, so the client can retry it, unless it
// failed because `acceptSignIn` now refuses the account.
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

import { type ClaimsCopier, idTokenClaims } from "./claims.js"
import type { ClientRegistry } from "./clients.js"
import { OAuthError as Errors, type OAuthError } from "./errors.js"
import { type JwtSigner, type TokenUse, usableAs } from "./jwt.js"
import { verifiesChallenge } from "./pkce.js"
import { type AuthorizationCode, type Records, secondsUntil, type TokenGrant, type UpstreamTokens } from "./records.js"
import { holdsScope, isAlwaysKept, narrowScope, type ScopeKey, splitScope } from "./scopes.js"
import { randomToken } from "./secrets.js"
import type { Upstream } from "./upstream.js"

export type TokenRequest = {
  clientId: string
  code?: string
  codeVerifier?: string
  grantType: string
  refreshToken?: string
  scope?: string
}

export type TokenResponse = {
  access_token: string
  expires_in: number
  refresh_token?: string
  scope: string
  token_type: "Bearer"
}

export type GrantSettings = {
  /** The reason to refuse a sign-in, given its id token's claims. Checked again on every refresh. */
  acceptSignIn: Option<(claims: Readonly<Record<string, unknown>>) => Option<string>>
  allowPlainPkce: boolean
  /** For upstream tokens that came without an `expires_in`. */
  defaultAccessTokenLifetime: number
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

/** How long a refused widening is not asked again: a day, so consent given later still lands. */
const DECLINED_WIDENING_TTL = 86_400

const REVOKED = "This sign-in was revoked. Sign in again."

/** Provider errors that say nothing about consent, so a refusal with one is not remembered. */
const TRANSIENT = ["server_error", "temporarily_unavailable"]

type ProviderRejected = Extract<OAuthError, { _tag: "ProviderRejected" }>

export const createGrants = (
  settings: GrantSettings,
  records: Records,
  clients: ClientRegistry,
  upstream: Upstream,
  signer: JwtSigner,
  copyClaims: ClaimsCopier,
  logger: { error: (...args: unknown[]) => void; warn: (...args: unknown[]) => void },
) => {
  const accessLifetime = (tokens: UpstreamTokens): number =>
    tokens.expiresIn > 0 ? tokens.expiresIn : settings.defaultAccessTokenLifetime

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
    clientId: string,
    tokens: UpstreamTokens,
    key: string,
    lifetime: number,
    extra: Option<Record<string, unknown>>,
    use: TokenUse,
  ) => {
    const issued = await signer.issue({
      clientId,
      extraClaims: extra.orUndefined(),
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

  /** An access token, and a refresh token when the provider gave one, both standing for `key`. */
  const issuePair = async (clientId: string, tokens: UpstreamTokens, key: string): Promise<TokenResponse> => {
    const extra = copyClaims({ accessToken: tokens.accessToken, idToken: tokens.idToken })
    const lifetime = accessLifetime(tokens)
    const accessToken = await grantFor(clientId, tokens, key, lifetime, extra, "access")
    const refresh = await refreshLifetime(tokens).fold(
      () => Promise.resolve(Option.none<string>()),
      async (seconds) => Option(await grantFor(clientId, tokens, key, seconds, extra, "refresh")),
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
    return Option.none()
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
    if (request.clientId === "" || (await clients.find(request.clientId)).isNone())
      return Left(Errors.unknownClient(request.clientId))
    const code = request.code ?? ""
    return (await records.codes.peek(code)).foldAsync<Either<OAuthError, TokenResponse>>(
      () => Left(invalidCode()),
      async (seen) =>
        seen._tag === "Spent"
          ? Left(usedCode())
          : (await redeemProblem(seen.code, request)).foldAsync<Either<OAuthError, TokenResponse>>(
              () => claimCode(code),
              (problem) => Left(problem),
            ),
    )
  }

  /** Takes a code that passed its checks, and issues tokens for it if this caller won it. */
  const claimCode = async (code: string): Promise<Either<OAuthError, TokenResponse>> =>
    (await records.codes.redeem(code)).foldAsync<Either<OAuthError, TokenResponse>>(
      () => Left(invalidCode()),
      async (claimed) => {
        // Written back whatever happens next, so a second attempt is told the code was used.
        await records.codes.spend(code, claimed._tag === "Active" ? claimed.code.expiresAt : claimed.expiresAt)
        return claimed._tag === "Spent" ? Left(usedCode()) : Right(await issueFor(claimed.code))
      },
    )

  const issueFor = async (issued: AuthorizationCode): Promise<TokenResponse> => {
    const key = randomToken()
    await keepUpstream(key, issued.upstreamTokens)
    const pair = await issuePair(issued.clientId, issued.upstreamTokens, key)
    await keepClient(issued.clientId)
    return pair
  }

  /**
   * Why `acceptSignIn` refuses the account behind a refresh, judged on the newest id token. A
   * session signed in without one (no `openid` then) has nothing to judge, and is let through:
   * refusing it would sign out every user of a server that adds `openid` later.
   */
  const refusal = (tokens: UpstreamTokens): Option<string> =>
    settings.acceptSignIn.flatMap((accept) =>
      Option(tokens.idToken).flatMap((idToken) => accept(idTokenClaims(idToken))),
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
    scope: Option<string>,
    widened: Option<string>,
  ): Promise<Either<OAuthError, TokenResponse>> => {
    return (await records.upstream.find(grant.upstreamTokenKey)).foldAsync<Either<OAuthError, TokenResponse>>(
      () => Left(Errors.invalidGrant("The sign-in behind this refresh token has expired.")),
      (current) => rotateFrom(grant, current, scope, widened),
    )
  }

  const rotateFrom = async (
    grant: TokenGrant,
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
        // Again, on the tokens this refresh started from: a revocation while the provider
        // answered must not be outrun by the newer issue time of what it answered with.
        if (await isRevoked(current)) return Left<OAuthError, TokenResponse>(Errors.signInRefused(REVOKED))
        // A provider that leaves scope or the id token out of a refresh keeps what it granted.
        const tokens = {
          ...fresh,
          idToken: Option(fresh.idToken)
            .filter((idToken) => idToken !== "")
            .orElse(() => Option(current.idToken).filter((idToken) => idToken !== ""))
            .orUndefined(),
          scope: fresh.scope.length > 0 ? fresh.scope : current.scope,
        }
        const refused = refusal(tokens)
        if (refused.isSome()) return Left<OAuthError, TokenResponse>(Errors.signInRefused(refused.getOrElse(() => "")))
        await keepUpstream(grant.upstreamTokenKey, tokens)
        // Only once the widened tokens are kept: a refresh refused or failed above widened nothing.
        if (wide) logWidened(grant.scope, tokens.scope)
        return Right<OAuthError, TokenResponse>(await issuePair(grant.clientId, tokens, grant.upstreamTokenKey))
      },
    )
  }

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

  const refresh = async (request: TokenRequest): Promise<Either<OAuthError, TokenResponse>> => {
    const claims = (await signer.verify(request.refreshToken ?? "")).filterOrElse(
      usableAs("refresh"),
      () => "an access token",
    )
    if (claims.isLeft()) return Left(Errors.invalidGrant("The refresh token is invalid or has expired."))
    const jti = claims.fold(
      () => "",
      (c) => c.jti,
    )
    return (await records.grants.take(jti)).foldAsync<Either<OAuthError, TokenResponse>>(
      () => answerAgain(jti, request),
      (grant) => refreshGrant(grant, request),
    )
  }

  /**
   * A used refresh token sent again within the window: the same answer, to the same client, while
   * its access token still resolves, so a revocation since then is not undone. A refresh still in
   * flight has no answer yet, so a repeat during it is refused and the provider is asked once.
   */
  const answerAgain = async (jti: string, request: TokenRequest): Promise<Either<OAuthError, TokenResponse>> => {
    const used = (): Either<OAuthError, TokenResponse> =>
      Left(Errors.invalidGrant("The refresh token was already used or has expired."))
    const answer = (await records.refreshed.find(jti)).filter(
      (a) => request.clientId === "" || request.clientId === a.clientId,
    )
    return answer.foldAsync(
      () => used(),
      async (a) =>
        (await resolve(a.response.access_token)).fold(
          () => used(),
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
  const refreshGrant = async (grant: TokenGrant, request: TokenRequest): Promise<Either<OAuthError, TokenResponse>> => {
    const putBack = (): Promise<void> =>
      restore(grant).catch((error: unknown) => {
        logger.error("[somamcp/oauth] could not put back a refresh token after a failed refresh:", error)
      })
    if (request.clientId !== "" && request.clientId !== grant.clientId) {
      await putBack()
      return Left(Errors.invalidGrant("The refresh token was issued to another client."))
    }
    const requested = Option(request.scope)
      .map(splitScope)
      .filter((scope) => scope.length > 0)
    const outcome = await Try.fromPromise(
      rotate(
        grant,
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
          (error) => (retryable(error) ? putBack() : Promise.resolve()),
          (response) =>
            Promise.all([keepAnswer(grant.jti, grant.clientId, response), keepClient(grant.clientId)]).then(() => {}),
        )
        return result
      },
    )
  }

  const token = (request: TokenRequest): Promise<Either<OAuthError, TokenResponse>> => {
    if (request.grantType === "authorization_code") return redeemCode(request)
    if (request.grantType === "refresh_token") return refresh(request)
    return Promise.resolve(Left(Errors.unsupportedGrantType(request.grantType)))
  }

  /** The upstream tokens behind one of the server's access tokens, if it is valid and current. */
  const resolve = async (bearer: string): Promise<Option<UpstreamTokens>> => {
    const jti = (await signer.verify(bearer))
      .toOption()
      .filter(usableAs("access"))
      .map((claims) => claims.jti)
    if (jti.isNone()) return Option.none()
    const grant = await records.grants.find(jti.getOrElse(() => ""))
    const tokens = await grant.fold(
      () => Promise.resolve(Option.none<UpstreamTokens>()),
      (g) => records.upstream.find(g.upstreamTokenKey),
    )
    return tokens.flatMapAsync(async (current) => ((await isRevoked(current)) ? Option.none() : Option(current)))
  }

  return { resolve, revokeUser, token }
}
