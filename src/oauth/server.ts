// The OAuth 2.1 authorization server, put together: it registers clients, runs the
// browser flow, issues and refreshes tokens, and resolves its tokens to the upstream ones.
import { Option, Set, Try } from "functype"

import type { Logger } from "../types/server.js"
import { type AcceptSignIn, createSignInCheck } from "./acceptance.js"
import { type AccessTokenClaims, createAssertionClaims, createClaimsSource } from "./accessClaims.js"
import { ALGORITHMS } from "./assertions.js"
import { createAuthorization } from "./authorization.js"
import { type ClaimsPolicy, createClaimsCopier } from "./claims.js"
import { createClientAuthentication } from "./clientAuthentication.js"
import { type ClientIdDocuments, createClientDocuments } from "./clientDocuments.js"
import { createClientRegistry, parseRedirectPatterns } from "./clients.js"
import { createGrants } from "./grants.js"
import {
  createAssertionGrant,
  FETCH_MS,
  ID_JAG_PROFILE,
  type IdentityAssertions,
  JWT_BEARER,
} from "./identityAssertions.js"
import { createJwtSigner } from "./jwt.js"
import { type AccessTokenKeys, createKeySet } from "./keys.js"
import { checkBaseUrl } from "./origin.js"
import { createRecords } from "./records.js"
import { createRemoteCache } from "./remoteCache.js"
import { canonicalResource, createResources, sameResource } from "./resources.js"
import { type AfterSignIn, createNextStep } from "./steps.js"
import { MIN_KEY_LENGTH } from "./stores/keyed.js"
import { isEncryptedStore } from "./stores/sealed.js"
import type { TokenStore } from "./stores/types.js"
import { createUpstream, type UpstreamConfig } from "./upstream.js"

/** Lifetimes in seconds. One left unset, or set to zero or less, takes its default. */
export type Lifetimes = {
  /** For upstream access tokens that came without an `expires_in`. Defaults to an hour. */
  accessToken?: number
  /**
   * The longest an access token lasts, whatever `expires_in` the provider gave its own. Unset, there is
   * no limit, except with `accessTokenKeys`, where it is an hour: a resource server that checks tokens by
   * itself accepts one until it expires, even after `revokeUser`.
   */
  accessTokenMax?: number
  /** Defaults to 5 minutes. */
  authorizationCode?: number
  /**
   * How long a client is kept after its last completed sign-in or refresh. Defaults to 90
   * days. Keep it longer than `refreshToken`, or a client can lapse while its refresh tokens
   * still work, and its next sign-in fails with `invalid_client`.
   */
  client?: number
  /**
   * How long a client is kept after it registers, until its first sign-in completes. Defaults
   * to a day. Registration is open to anyone, so this is what keeps junk registrations from
   * filling the store. Never longer than `client`; keep it longer than `transaction` plus
   * `authorizationCode`, or a sign-in can lapse before it finishes.
   */
  unclaimedClient?: number
  /** For upstream refresh tokens that came without a lifetime. Defaults to 30 days. */
  refreshToken?: number
  /** How long a sign-in may take, from /oauth/authorize to the callback, `afterSignIn`'s steps included. Defaults to 10 minutes. */
  transaction?: number
}

/**
 * - `acceptSignIn` — given the id token's claims, the reason to refuse a sign-in, or
 *   `undefined` to accept it. When `scopes` include `openid`, every request asks for it, and a
 *   sign-in that still comes back without an id token is refused. It runs again on every
 *   refresh, so a rule tightened later ends sessions it now refuses. A session signed in
 *   without an id token (before `openid` was added) has nothing to check, and keeps refreshing.
 *   It may return a promise, to ask an account registry. Its second argument says what the sign-in
 *   is for: `clientId`, `resource` (the MCP server, one of `resources`, or `baseUrl` when that is unset) and the provider's
 *   `tokens`. If it throws or rejects, nothing is issued and the error is logged: the client gets
 *   `server_error`, and a refresh can be tried again. Give it a timeout of its own: a
 *   sign-in or refresh waits for it, and a refresh that never finishes loses the session. A refresh answered again within `refreshRetryWindow` doesn't
 *   run it, and neither does an MCP call: to end an account's sessions at once, call `revokeUser` too.
 * - `accessTokenClaims` — what access tokens say about their user: a hook that looks the user up,
 *   such as in your own directory, and returns the claims to put in the token, or `{ refuse: reason }`.
 *   The token carries exactly those claims, arrays included, and the `claims` setting isn't used;
 *   refresh tokens don't carry them. It runs when a code is redeemed and on every refresh, after
 *   `acceptSignIn`. A refusal ends the sign-in or the session with `invalid_grant`. If it throws, or
 *   returns a claim the server sets itself (`aud`, `client_id`, `exp`, `iat`, `iss`, `jti`, `nbf`, `scope`,
 *   `token_use`), nothing is issued and the error is logged: the client gets `server_error`, and can try
 *   the same code or refresh token again. Its second argument's `signal` aborts when an assertion's
 *   time is up; a sign-in and a refresh bring none, so give them a timeout. Like `acceptSignIn`, it doesn't
 *   run for a refresh answered again within `refreshRetryWindow`, or for an MCP call.
 * - `accessTokenKeys` — sign access tokens with a key of yours, ES256 or RS256, and publish the public
 *   half at `/.well-known/jwks.json`, so a resource server that isn't somamcp, such as a gateway, can
 *   check them by itself. They follow RFC 9068: `typ` is `at+jwt`, `scope` one string, and `sub` the
 *   user, from `accessTokenClaims` or else the id token's `subjectClaim`. Refresh tokens stay HS256, so
 *   `jwtSigningKey` is still needed, and access tokens already issued keep working. Creating the server
 *   throws on a key of the wrong shape, or when `scopes` lack `openid` and there is no `accessTokenClaims`,
 *   because nothing could name the user. Unset, every token is HS256.
 * - `afterSignIn` — a step between the sign-in and the client's code, such as connecting another
 *   account. It runs once `acceptSignIn` lets the account in, and gets who signed in and what for
 *   (`SignInStep`). A `Response` pauses the sign-in and is what the user sees, such as a redirect to
 *   a vendor's sign-in; `undefined` issues the code. When the step is done, send the browser to
 *   `resumeUrl`: `acceptSignIn` and `afterSignIn` run again there, so decide by what is on record,
 *   such as whether the account is connected, and return `undefined` once nothing is left to ask.
 *   In the route the step comes back to, call the provider's `pausedSignIn` to learn whose sign-in
 *   it is. The whole sign-in must finish within `lifetimes.transaction`, and in the browser that
 *   started it: with this set, the server ties the two with a cookie. If it throws or rejects, the
 *   sign-in ends with `server_error` and the error is logged. It doesn't run on a refresh. With
 *   `openid` in `scopes`, a sign-in that comes back without an id token is refused first. A page you
 *   return is served as it is, so set its own security headers. A custom `store` needs `take`, or
 *   resuming several times at once can issue several codes.
 * - `allowedRedirectUriPatterns` — the redirect URIs a client may register, as
 *   `http(s)://host[:port][/path]`. The scheme and host match literally; `*` (any run) and `?`
 *   (one character) match only in the path and query, and a pattern with no path allows any path
 *   on its origin. A `*` port and plain http are for loopback hosts only. Creating the server
 *   throws on a pattern outside these rules. Unset allows loopback URIs only; `[]` allows none.
 *   A registration is all or nothing: one URI off the list refuses the whole request, and the
 *   server logs a warning with the scheme and host of those it refused, up to ten. Some clients register URIs on several hosts
 *   at once; Gemini lists `oauth-redirect.googleusercontent.com`,
 *   `oauth-redirect-sandbox.googleusercontent.com` and `oauth-redirect-test.googleusercontent.com`,
 *   so all three must be allowed.
 * - `allowPlainPkce` — accept PKCE `plain` as well as `S256`. Defaults to false: OAuth 2.1 and
 *   the MCP spec require `S256`.
 * - `authorizationResponseIss` — send `iss` on redirects back to the client (RFC 9207). Defaults to true.
 * - `baseUrl` — the server's public URL. It is the issuer of its tokens, and their
 *   audience unless `resources` is set, so it must not change while tokens are in use. It must be an origin, with no path: creating the
 *   server throws otherwise.
 * - `claims` — which upstream claims to copy into issued tokens. Off by default: tools get the
 *   user from the session, and clients treat the token as opaque.
 * - `clientIdDocuments` — accept clients known by a client ID metadata document: their `client_id` is an
 *   https URL, and the JSON there says where they may return, so they never register. Claude prefers it
 *   to registering when the server offers both. `allow` lists the hosts, such as `claude.ai`, or single
 *   documents to accept, and nothing else is fetched. `allowedRedirectUriPatterns` still applies. A
 *   document is fetched with `fetch`, and kept as its `Cache-Control` says, between 5 minutes and a
 *   day; while its host is down, the last copy serves for another day. Needs
 *   `authorizationResponseIss`. Creating the server throws on an entry that is neither a host nor a
 *   document's URL. Taking one off the list, or `allow: []`, ends those clients' sessions at their next
 *   refresh. Unset, no document is fetched.
 * - `consentRequired` — show the consent page before the provider's sign-in. Defaults to true.
 * - `encryptionKey` — encrypts the store's contents. Unset generates one per process, so
 *   stored tokens do not survive a restart; `false` stores them unencrypted. Use a random one of at
 *   least 32 characters: the server warns about a shorter one.
 * - `identityAssertions` — take an issuer's word for who a user is, through the JWT bearer grant (RFC 7523),
 *   so Claude's auto-connect needs no sign-in screen. People can still sign in as before. `trustedIssuers`
 *   lists whom to trust, and `accessTokenClaims` alone decides who gets in: `acceptSignIn`, and the Azure
 *   provider's tenant check, don't run. The client must prove who it is with `private_key_jwt`, and gets an
 *   access token for an hour at most, with no refresh token. `revokeUser` doesn't reach these tokens. A
 *   client whose document offers `private_key_jwt` must then use it for ordinary sign-ins too. Creating the
 *   server throws without `accessTokenClaims`, `accessTokenKeys`, `clientIdDocuments` and `resources`, or with
 *   a store that lacks `add`. The store must outlive the process and be shared by every instance, or a
 *   copied assertion works again.
 * - `jwtSigningKey` — signs issued tokens. Unset generates one per process, so tokens stop
 *   working on restart. Use a random one of at least 32 characters: the server warns about a shorter one.
 * - `refreshRetryWindow` — seconds after a refresh during which its used refresh token, sent
 *   again by the same client (or by a request naming none), gets the same answer instead of
 *   `invalid_grant`. It saves the sign-in of a client whose connection dropped before the answer
 *   arrived, and costs single use for that long: whoever holds the used token gets the live
 *   ones. Defaults to 60; `0` turns it off. Floored to whole seconds, so a value below 1 also
 *   turns it off. Creating the server throws on a negative or non-finite value.
 * - `refuseRegistration` — asked before each `/oauth/register`; a `Response` refuses it. See
 *   the field.
 * - `resources` — the MCP servers this one signs people in for, by URL, such as
 *   `https://mcp.example.com/mcp`. Each token is then for the one its sign-in named in `resource`
 *   (RFC 8707), its `aud`, and opens no other; a refresh can't change it. A sign-in that names none,
 *   several, or one off the list is refused with `invalid_target`. URLs match whatever the case of
 *   the host, with or without one trailing slash. List this server's own MCP endpoint too if it
 *   serves tools. People signed in before the list was set stay signed in, to this server alone;
 *   taking an entry off, or unsetting the list, ends the sign-ins tied to it. Creating the server throws on an empty list, or an entry
 *   that isn't an absolute http(s) URL without a fragment. Unset, `resource` is ignored and every
 *   token is for this server.
 * - `scopes` — the most the server asks the provider for. A client's `scope` narrows the list
 *   and never adds to it; `openid` and `offline_access` stay whenever the list has them.
 * - `store` — where clients, codes and tokens live. Defaults to memory.
 * - `subjectClaim` — the id token claim that names a user to `revokeUser`. Defaults to `sub`, and
 *   to `oid` on the Azure provider.
 * - `widenScopesOnRefresh` — when `scopes` gain one a signed-in user's grant lacks, ask the
 *   provider for the whole list on their next refresh, so they get it without signing in again.
 *   A provider that refuses (Microsoft, before consent: AADSTS65001) is asked again for the
 *   grant, so the refresh still works, and that sign-in isn't widened to the same list again
 *   for a day. Only a refresh that names no scope is widened; a client never adds to its
 *   grant. A user who narrowed `scope` at sign-in is widened to the whole list. A refresh that
 *   gains scopes logs a warning naming them. Off by default.
 */
export type OAuthProxyConfig = {
  acceptSignIn?: AcceptSignIn
  accessTokenClaims?: AccessTokenClaims
  accessTokenKeys?: AccessTokenKeys
  afterSignIn?: AfterSignIn
  allowedRedirectUriPatterns?: ReadonlyArray<string>
  allowPlainPkce?: boolean
  authorizationResponseIss?: boolean
  baseUrl: string
  claims?: boolean | ClaimsPolicy
  clientIdDocuments?: ClientIdDocuments
  consentRequired?: boolean
  encryptionKey?: string | false
  fetch?: (url: string, init: RequestInit) => Promise<Response>
  identityAssertions?: IdentityAssertions
  jwtSigningKey?: string
  lifetimes?: Lifetimes
  logger?: Pick<Logger, "error" | "warn">
  refreshRetryWindow?: number
  /**
   * Asked before each `/oauth/register`, with the request: a `Response` refuses the
   * registration and is served as-is, so it can set its own status and `Retry-After`; nothing
   * lets it through. Registration is open to anyone, so use it to rate-limit, for example by the
   * client IP your proxy forwards. It runs before the body is read, and gets the request's method,
   * URL and headers with no body, so it can't be made to read an uncapped one. If it throws, the
   * registration is refused with a 500.
   */
  // eslint-disable-next-line functype/prefer-option -- consumer-facing callback; see the note in types/core.ts on why public types stay plain
  refuseRegistration?: (request: Request) => Response | undefined | Promise<Response | undefined>
  resources?: ReadonlyArray<string>
  scopes: ReadonlyArray<string>
  store?: TokenStore
  subjectClaim?: string
  upstream: UpstreamConfig
  widenScopesOnRefresh?: boolean
}

/** Authorization server metadata (RFC 8414), as served at `/.well-known/oauth-authorization-server`. */
type AuthorizationServerMetadata = {
  readonly authorization_grant_profiles_supported?: ReadonlyArray<string>
  readonly authorization_endpoint: string
  readonly authorization_response_iss_parameter_supported?: boolean
  readonly client_id_metadata_document_supported?: boolean
  readonly code_challenge_methods_supported: ReadonlyArray<string>
  readonly grant_types_supported: ReadonlyArray<string>
  readonly issuer: string
  readonly jwks_uri?: string
  readonly registration_endpoint: string
  readonly response_types_supported: ReadonlyArray<string>
  readonly scopes_supported: ReadonlyArray<string>
  readonly token_endpoint: string
  readonly token_endpoint_auth_methods_supported: ReadonlyArray<string>
  readonly token_endpoint_auth_signing_alg_values_supported?: ReadonlyArray<string>
}

/** Where the public keys are served. */
export const JWKS_PATH = "/.well-known/jwks.json" as const

const DEFAULTS = {
  accessToken: 3600,
  authorizationCode: 300,
  client: 7_776_000,
  refreshToken: 2_592_000,
  transaction: 600,
  unclaimedClient: 86_400,
} as const

/** The cap on access tokens signed with `accessTokenKeys`, unless `lifetimes.accessTokenMax` says otherwise. */
const DEFAULT_KEYED_ACCESS_TOKEN_MAX = 3600

/** How long a used refresh token still gets its refresh's answer, unless `refreshRetryWindow` says otherwise. */
const DEFAULT_REFRESH_RETRY_WINDOW = 60

/**
 * @interop Refused when the server is created, so a pattern that would let a client register a
 * host it runs never serves a sign-in. The factory has no other way to report a bad config.
 */
const redirectPatternsOrThrow = (patterns: ReadonlyArray<string> | undefined) =>
  parseRedirectPatterns(Option(patterns)).fold(
    (error) => {
      throw error
    },
    (parsed) => parsed,
  )

/**
 * What differs between runtimes. Node can generate keys, keep a store of its own and run a
 * cleanup timer; a Worker can do none of these outside a request, and its isolates share
 * nothing, so it must be given them.
 */
export type Platform = {
  /** A cleanup timer, where the runtime has one. */
  readonly background: Option<(intervalMs: number, run: () => void) => () => void>
  /** Keys and a store to use when the config names none, where the runtime can make them. */
  readonly defaults: Option<{ readonly key: () => string; readonly store: () => TokenStore }>
  /** Wraps the store in encryption under `key`. */
  readonly encrypt: (store: TokenStore, key: string, logger: Pick<Logger, "error">) => TokenStore
}

/**
 * @interop Refused when the server is created: the factory has no other way to report a bad
 * config. The portable entry's types already require all three.
 */
const required = (name: string): never => {
  throw new Error(
    `[somamcp/oauth] ${name} is required here: this runtime can't generate keys or keep a store of its own.`,
  )
}

/**
 * Web Crypto refuses a zero-length HMAC key, so an empty one would fail every token check.
 *
 * @interop Refused when the server is created, as `required` is.
 */
const checkSigningKey = (key: string | undefined): void => {
  if (key === "")
    throw new Error("[somamcp/oauth] jwtSigningKey is empty. Set a random key, or leave it unset to generate one.")
}

/**
 * A short key can be guessed, at leisure, from one token or stored value. Only a warning: refusing it would stop
 * a server that runs today, and a new key signs everyone out. The portable entry, which came later, refuses it.
 */
const warnIfShort = (name: string, key: string | false | undefined, logger: Pick<Logger, "warn">): void => {
  if (typeof key === "string" && key.length < MIN_KEY_LENGTH)
    logger.warn(
      `[somamcp/oauth] ${name} is under ${MIN_KEY_LENGTH} characters, so it could be guessed. Use a random one, such as \`openssl rand -base64 32\` prints. Changing it signs everyone out.`,
    )
}

/** @interop Refused when the server is created: the factory has no other way to report a bad config. */
const retryWindowOrThrow = (seconds: number | undefined): number => {
  const window = seconds ?? DEFAULT_REFRESH_RETRY_WINDOW
  if (!Number.isFinite(window) || window < 0)
    throw new Error(
      `[somamcp/oauth] refreshRetryWindow must be zero or more seconds, not ${String(seconds)}. Set 0 to turn it off.`,
    )
  return Math.floor(window)
}

/** @interop Refused when the server is created: the factory has no other way to report a bad config. */
const resourcesOrThrow = (resources: ReadonlyArray<string> | undefined): Option<ReadonlyArray<string>> => {
  const configured = Option(resources)
  if (configured.exists((list) => list.length === 0))
    throw new Error("[somamcp/oauth] resources is empty, so no one could sign in. Leave it unset for a single server.")
  const bad = configured.getOrElse(() => []).filter((uri) => canonicalResource(uri).isNone())
  if (bad.length > 0)
    throw new Error(
      `[somamcp/oauth] resources must be absolute http(s) URLs with no fragment, such as https://mcp.example.com/mcp; got "${bad.join('", "')}".`,
    )
  return configured
}

/**
 * A token signed with `accessTokenKeys` needs a `sub`, which without a hook comes from the id token.
 *
 * @interop Refused when the server is created: the factory has no other way to report a bad config.
 */
const checkSubject = (config: OAuthProxyConfig): void => {
  if (
    config.accessTokenKeys !== undefined &&
    config.accessTokenClaims === undefined &&
    !config.scopes.includes("openid")
  )
    throw new Error(
      "[somamcp/oauth] accessTokenKeys needs openid in scopes, or accessTokenClaims: otherwise no access token could name its user in sub.",
    )
}

/**
 * The draft makes `iss` on every redirect a must (§7), so a client can tell whose answer it got.
 *
 * @interop Refused when the server is created: the factory has no other way to report a bad config.
 */
const checkIssuerSent = (config: OAuthProxyConfig): void => {
  if (config.clientIdDocuments !== undefined && config.authorizationResponseIss === false)
    throw new Error("[somamcp/oauth] clientIdDocuments needs authorizationResponseIss, so leave that unset or true.")
}

const isIssuerUrl = (issuer: string): boolean =>
  Try(() => new URL(issuer))
    .toOption()
    .exists((url) => url.protocol === "https:" && url.username === "" && url.password === "" && !/[?#]/.test(issuer))

/**
 * Everything the JWT bearer grant can't be safe, or any use, without.
 *
 * @interop Refused when the server is created: the factory has no other way to report a bad config.
 */
const checkAssertions = (config: OAuthProxyConfig, store: TokenStore, logger: Pick<Logger, "warn">): void => {
  const given = config.identityAssertions
  if (given === undefined) return
  const issuers = given.trustedIssuers.map((entry) => entry.issuer)
  const bad = issuers.filter((issuer) => !isIssuerUrl(issuer))
  const { defaultResource } = given
  const problems = [
    ...(config.accessTokenClaims === undefined ? ["accessTokenClaims, which alone decides who gets in"] : []),
    ...(config.accessTokenKeys === undefined ? ["accessTokenKeys, or nothing could check its tokens"] : []),
    ...(config.clientIdDocuments === undefined ? ["clientIdDocuments, or no client could use it"] : []),
    ...(config.resources === undefined ? ["resources, which its tokens are for"] : []),
    ...(issuers.length === 0 ? ["a trusted issuer"] : []),
    ...(bad.length > 0 ? [`https URLs with no query or fragment as issuers, not "${bad.join('", "')}"`] : []),
    ...(Set(issuers).size === issuers.length ? [] : ["each trusted issuer once"]),
    ...(defaultResource === undefined || (config.resources ?? []).some((uri) => sameResource(uri, defaultResource))
      ? []
      : ["a defaultResource that is one of resources"]),
    ...(store.add === undefined ? ["a store with add, as one atomic operation"] : []),
  ]
  if (problems.length > 0) throw new Error(`[somamcp/oauth] identityAssertions needs ${problems.join("; ")}.`)
  if (config.acceptSignIn !== undefined)
    logger.warn(
      "[somamcp/oauth] acceptSignIn doesn't run for identityAssertions: accessTokenClaims alone decides who gets in there.",
    )
  if (config.store === undefined)
    logger.warn(
      "[somamcp/oauth] identityAssertions with no store: used assertions are forgotten on restart, and could be used again until they expire.",
    )
}

/** `ownEndpoint` reads the MCP path this server is mounted at, once it is (resources.ts). */
export const createAuthorizationServer = (
  config: OAuthProxyConfig,
  platform: Platform,
  ownEndpoint: () => Option<string> = () => Option.none(),
) => {
  const logger = config.logger ?? console
  // An unset, zero or negative lifetime takes the default: to a store, a ttl of 0 means "never expires".
  const lifetime = (name: keyof typeof DEFAULTS): number =>
    Option(config.lifetimes?.[name])
      .filter((seconds) => seconds > 0)
      .getOrElse(() => DEFAULTS[name])
  const lifetimes = {
    accessToken: lifetime("accessToken"),
    authorizationCode: lifetime("authorizationCode"),
    client: lifetime("client"),
    refreshToken: lifetime("refreshToken"),
    transaction: lifetime("transaction"),
  }
  // An unclaimed client never outlives a claimed one.
  const unclaimedClient = Math.min(lifetime("unclaimedClient"), lifetimes.client)
  // Only a value the caller set: one that fell back to the default was never theirs to cap.
  if (Option(config.lifetimes?.unclaimedClient).exists((seconds) => seconds > lifetimes.client))
    logger.warn(
      `[somamcp/oauth] lifetimes.unclaimedClient is longer than lifetimes.client, so a new client is kept for ${lifetimes.client} seconds.`,
    )
  checkBaseUrl(config.baseUrl)
  checkSigningKey(config.jwtSigningKey)
  checkSubject(config)
  checkIssuerSent(config)
  const keys = Option(config.accessTokenKeys).map(createKeySet)
  const redirectPatterns = redirectPatternsOrThrow(config.allowedRedirectUriPatterns)
  const allowPlainPkce = config.allowPlainPkce ?? false
  const sendIssuer = config.authorizationResponseIss ?? true

  // A store the server makes for itself is its own to close; a store passed in is the caller's.
  const generatedKey = (name: string): string =>
    platform.defaults.fold(
      () => required(name),
      (defaults) => defaults.key(),
    )
  const ownStore = Option(config.store).fold(
    () =>
      Option(
        platform.defaults.fold(
          () => required("store"),
          (defaults) => defaults.store(),
        ),
      ),
    () => Option.none<TokenStore>(),
  )
  const plainStore = ownStore.getOrElse(() => config.store as TokenStore)
  if (config.store !== undefined && config.encryptionKey === undefined && !isEncryptedStore(plainStore))
    logger.warn("[somamcp/oauth] no encryptionKey: stored tokens will not survive a restart.")
  if (lifetimes.client < lifetimes.refreshToken)
    logger.warn(
      "[somamcp/oauth] lifetimes.client is shorter than lifetimes.refreshToken: clients can lapse while signed in.",
    )
  if (unclaimedClient < lifetimes.transaction + lifetimes.authorizationCode)
    logger.warn(
      `[somamcp/oauth] a new client is kept for ${unclaimedClient} seconds (${unclaimedClient < lifetime("unclaimedClient") ? "lifetimes.client caps it" : "lifetimes.unclaimedClient"}), less than lifetimes.transaction (${lifetimes.transaction}) plus lifetimes.authorizationCode (${lifetimes.authorizationCode}): it can lapse before its first sign-in finishes.`,
    )
  if (config.jwtSigningKey === undefined)
    logger.warn("[somamcp/oauth] no jwtSigningKey: issued tokens will stop working on restart.")
  warnIfShort("jwtSigningKey", config.jwtSigningKey, logger)
  // A store that encrypts by itself doesn't use this one.
  if (!isEncryptedStore(plainStore)) warnIfShort("encryptionKey", config.encryptionKey, logger)
  const store =
    config.encryptionKey === false || isEncryptedStore(plainStore)
      ? plainStore
      : platform.encrypt(plainStore, config.encryptionKey ?? generatedKey("encryptionKey"), logger)

  checkAssertions(config, store, logger)
  const records = createRecords(store)
  const acceptSignIn = Option(config.acceptSignIn).map((accept) => createSignInCheck(accept, logger))
  const afterSignIn = Option(config.afterSignIn).map((after) => createNextStep(after, logger))
  const fetchOut = config.fetch ?? ((url: string, init: RequestInit) => fetch(url, init))
  const upstream = createUpstream(config.upstream, {
    defaultAccessTokenLifetime: lifetimes.accessToken,
    fetch: fetchOut,
    logger,
  })
  // Endpoints hang off the origin with one slash; the issuer stays `baseUrl` as given, trailing slash and all.
  const endpoint = (path: string): string => `${config.baseUrl.replace(/\/+$/, "")}${path}`
  const resources = createResources(config.baseUrl, resourcesOrThrow(config.resources), ownEndpoint)
  const documents = Option(config.clientIdDocuments).map(({ allow }) =>
    createClientDocuments(
      {
        allow,
        authenticates: config.identityAssertions !== undefined,
        fetch: fetchOut,
        reserved: (url) =>
          sameResource(url, config.baseUrl) || (config.resources ?? []).some((resource) => sameResource(resource, url)),
      },
      records,
      logger,
    ),
  )
  const clients = createClientRegistry(
    records,
    redirectPatterns,
    {
      claimed: lifetimes.client,
      unclaimed: unclaimedClient,
    },
    logger,
    documents,
  )
  const signer = createJwtSigner(
    config.baseUrl,
    config.jwtSigningKey ?? generatedKey("jwtSigningKey"),
    resources.known,
    keys,
  )
  const authorization = createAuthorization(
    {
      acceptSignIn,
      afterSignIn,
      allowPlainPkce,
      authorizationCodeLifetime: lifetimes.authorizationCode,
      callbackUrl: endpoint("/oauth/callback"),
      consentUrl: endpoint("/oauth/consent"),
      consentRequired: config.consentRequired ?? true,
      issuer: config.baseUrl,
      providerName: config.upstream.name,
      resumeUrl: endpoint("/oauth/resume"),
      scopes: config.scopes,
      sendIssuer,
      transactionLifetime: lifetimes.transaction,
    },
    records,
    clients,
    upstream,
    resources,
  )
  const subjectClaim = config.subjectClaim ?? "sub"
  const accessTokenMax = Option(config.lifetimes?.accessTokenMax)
    .filter((seconds) => seconds > 0)
    .orElse(() => keys.map(() => DEFAULT_KEYED_ACCESS_TOKEN_MAX))
  const scopeKey = config.upstream.scopeKey ?? ((scope: string) => scope)
  const assertions = Option(config.identityAssertions).flatMap((given) =>
    documents
      .flatMap((known) => Option(config.accessTokenClaims).map((hook) => ({ hook, known })))
      .map(({ hook, known }) => {
        const cache = createRemoteCache(fetchOut, records, logger)
        return {
          authentication: createClientAuthentication(
            { issuer: config.baseUrl, takesKeysFrom: known.takesKeysFrom, timeoutMs: FETCH_MS },
            cache,
            records,
            logger,
          ),
          grant: createAssertionGrant(
            { ...given, issuer: config.baseUrl, scopeKey, scopes: config.scopes },
            {
              cache,
              claimsFor: createAssertionClaims(hook, logger),
              lifetime: accessTokenMax.getOrElse(() => DEFAULT_KEYED_ACCESS_TOKEN_MAX),
              records,
              resources,
              signer,
            },
            logger,
          ),
        }
      }),
  )
  const grants = createGrants(
    {
      acceptSignIn,
      accessTokenMax,
      allowPlainPkce,
      defaultAccessTokenLifetime: lifetimes.accessToken,
      issuer: config.baseUrl,
      refreshRetryWindow: retryWindowOrThrow(config.refreshRetryWindow),
      refreshTokenLifetime: lifetimes.refreshToken,
      scopeKey,
      scopes: config.scopes,
      subjectClaim,
      widenScopesOnRefresh: config.widenScopesOnRefresh ?? false,
    },
    records,
    clients,
    upstream,
    signer,
    resources,
    createClaimsSource(
      {
        copyClaims: createClaimsCopier(config.claims ?? false, logger),
        hook: Option(config.accessTokenClaims),
        needsSubject: keys.isSome(),
        subjectClaim,
      },
      logger,
    ),
    assertions,
    logger,
  )

  // A custom store relies on this timer for its cleanup. A Worker has none: its store sweeps itself.
  const stopCleanup = platform.background.fold(
    () => () => {},
    (every) =>
      every(60_000, () => {
        // Inside the promise, so a custom store that throws is logged like one that rejects.
        Promise.resolve()
          .then(() => store.cleanup())
          .catch((error: unknown) => logger.error("[somamcp/oauth] store cleanup failed:", error))
      }),
  )

  const takesAssertions = assertions.isSome()
  /** Authorization server metadata (RFC 8414), with keys in the order FastMCP served them. */
  const metadata = (): AuthorizationServerMetadata => ({
    authorization_endpoint: endpoint("/oauth/authorize"),
    ...(takesAssertions ? { authorization_grant_profiles_supported: [ID_JAG_PROFILE] } : {}),
    ...(sendIssuer ? { authorization_response_iss_parameter_supported: true } : {}),
    ...(config.clientIdDocuments === undefined ? {} : { client_id_metadata_document_supported: true }),
    code_challenge_methods_supported: allowPlainPkce ? ["S256", "plain"] : ["S256"],
    grant_types_supported: ["authorization_code", "refresh_token", ...(takesAssertions ? [JWT_BEARER] : [])],
    issuer: config.baseUrl,
    ...keys.fold(
      () => ({}),
      () => ({ jwks_uri: endpoint(JWKS_PATH) }),
    ),
    registration_endpoint: endpoint("/oauth/register"),
    response_types_supported: ["code"],
    scopes_supported: config.scopes,
    token_endpoint: endpoint("/oauth/token"),
    // Public clients authenticate with PKCE alone; confidential ones may send their secret.
    token_endpoint_auth_methods_supported: [
      "none",
      "client_secret_basic",
      "client_secret_post",
      ...(takesAssertions ? ["private_key_jwt"] : []),
    ],
    ...(takesAssertions ? { token_endpoint_auth_signing_alg_values_supported: ALGORITHMS } : {}),
  })

  return {
    authorize: authorization.authorize,
    callback: authorization.callback,
    close: (): void => {
      stopCleanup()
      ownStore.forEach((s) => s.close?.())
    },
    decide: authorization.decide,
    hasSteps: afterSignIn.isSome(),
    issuer: config.baseUrl,
    /** The public keys, when `accessTokenKeys` is set. */
    jwks: keys.map((set) => set.jwks),
    metadata,
    pausedSignIn: authorization.pausedSignIn,
    providerName: config.upstream.name,
    register: clients.register,
    refuseRegistration: Option(config.refuseRegistration),
    resolve: grants.resolve,
    resume: authorization.resume,
    revokeUser: grants.revokeUser,
    scopes: config.scopes,
    token: grants.token,
  }
}

export type AuthorizationServer = ReturnType<typeof createAuthorizationServer>
