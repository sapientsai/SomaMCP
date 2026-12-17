// Auth providers for createServer({ auth }): the server becomes its own OAuth authorization
// server in front of an upstream provider, and tools see the upstream provider's tokens.
import { Option, Ref } from "functype"

import type { AuthProvider } from "../types/auth.js"
import type { AcceptSignIn } from "./acceptance.js"
import { idTokenClaims } from "./claims.js"
import { createOAuthRoutes } from "./http.js"
import { bearerOf, mcpChallenge, mcpScopeChallenge } from "./protectedResource.js"
import type { UpstreamTokens } from "./records.js"
import { createAuthorizationServer, type OAuthProxyConfig, type Platform } from "./server.js"
import type { SignInStep } from "./steps.js"
import type { TokenStore } from "./stores/types.js"

/** What tools see as `context.session`: the upstream provider's tokens, and who signed in. */
export type OAuthSession = {
  accessToken: string
  /** The id token's claims, or `{}` when the provider sent none (no `openid` scope). */
  claims: Readonly<Record<string, unknown>>
  /** Epoch seconds. */
  expiresAt?: number
  idToken?: string
  refreshToken?: string
  scopes: ReadonlyArray<string>
}

/**
 * The Azure provider's session. `oid` is the user's object id, `tid` their tenant, and `upn`
 * their sign-in name (`preferred_username`). All three come from the id token, so they are
 * unset without the `openid` scope. FastMCP declared `upn` here but never set it.
 */
export type AzureSession = OAuthSession & { oid?: string; tid?: string; upn?: string }

export type OAuthAuthProvider<S extends OAuthSession = OAuthSession> = AuthProvider<S> & {
  /** Stop the server's timers, and close the store if the server made it. */
  close: () => void
  /**
   * The sign-in `afterSignIn` paused, for a route of yours that does the step: give it the request and
   * the sign-in's `transactionId`, which the step's own OAuth request carries as `state`. It is
   * `undefined` when the sign-in has expired or finished, or the request comes from a browser other
   * than the one that started it, so refuse the step then. The route must be on `baseUrl`'s host, and
   * reached by a link, a redirect or a form on that host: the cookie isn't sent with a form posted
   * from another site.
   */
  // eslint-disable-next-line functype/prefer-option -- consumer-facing method; see the note in types/core.ts on why public types stay plain
  pausedSignIn: (request: Request, transactionId: string) => Promise<SignInStep | undefined>
  /**
   * End every sign-in `subject` holds now: their access tokens stop working at once, their next
   * refresh gets `invalid_grant`, and they can sign in again. `subject` is the id token's
   * `subjectClaim`: `sub`, or `oid` on the Azure provider. A sign-in made without that claim, such
   * as one without `openid`, can't be matched. To keep someone out, use `acceptSignIn` as well.
   * The provider's own tokens aren't revoked with the provider; this server just stops using them.
   */
  revokeUser: (subject: string) => Promise<void>
  /**
   * The session behind a bearer token this server issued: who signed in, as tools on this server
   * see it, or `undefined` when the token isn't valid. It is what an MCP server that trusts this one
   * asks for in `createResourceServerProvider`'s `verify`, and `resource` works as in `upstreamTokens`.
   * It holds the provider's access, id and refresh tokens, so never send it whole to another server:
   * pick the fields that server needs.
   */
  // eslint-disable-next-line functype/prefer-option -- consumer-facing method; see the note in types/core.ts on why public types stay plain
  sessionFor: (bearer: string, resource?: string) => Promise<S | undefined>
  /**
   * The upstream tokens behind a bearer token this server issued, or `undefined` when it is
   * not valid. For routes that check tokens themselves.
   *
   * `resource` is the URL of the MCP server being called, one of the config's `resources`: a token
   * for any other is `undefined`. Pass it when asking on another server's behalf. Without it, only
   * a token for this server passes.
   */
  // eslint-disable-next-line functype/prefer-option -- consumer-facing method; see the note in types/core.ts on why public types stay plain
  upstreamTokens: (bearer: string, resource?: string) => Promise<UpstreamTokens | undefined>
}

const toSession = (tokens: UpstreamTokens): OAuthSession => ({
  accessToken: tokens.accessToken,
  claims: Option(tokens.idToken)
    .map(idTokenClaims)
    .getOrElse(() => ({})),
  expiresAt: Math.floor(tokens.issuedAt.getTime() / 1000) + tokens.expiresIn,
  idToken: tokens.idToken,
  refreshToken: tokens.refreshToken,
  scopes: tokens.scope,
})

/** An OAuth server in front of any upstream OAuth 2.0 provider. */
export const createOAuthProxyProvider = (config: OAuthProxyConfig, platform: Platform): OAuthAuthProvider =>
  buildProvider(config, platform, toSession)

const buildProvider = <S extends OAuthSession>(
  config: OAuthProxyConfig,
  platform: Platform,
  sessionOf: (tokens: UpstreamTokens) => S,
): OAuthAuthProvider<S> => {
  // Known once createServer mounts the routes, and read on each use: `start()` can move the endpoint.
  const mounted = Ref(Option.none<() => string>())
  const server = createAuthorizationServer(config, platform, () => mounted.get().map((endpoint) => endpoint()))
  const routes = createOAuthRoutes(server, config.logger ?? console)
  return {
    authenticate: async (request) =>
      bearerOf(Option(request)).fold(
        () => Promise.resolve(undefined),
        async (bearer) => (await server.resolve(bearer)).map(sessionOf).orUndefined(),
      ),
    challenge: mcpChallenge(server.issuer, config.logger ?? console),
    close: server.close,
    pausedSignIn: async (request, transactionId) =>
      (await server.pausedSignIn(transactionId, request.headers.get("cookie") ?? "")).orUndefined(),
    revokeUser: server.revokeUser,
    routes: (endpoint) => {
      mounted.set(Option(endpoint))
      return routes(endpoint)
    },
    scopeChallenge: mcpScopeChallenge(server.issuer, server.scopes, config.logger ?? console),
    sessionFor: async (bearer, resource) =>
      (await server.resolve(bearer, Option(resource))).map(sessionOf).orUndefined(),
    upstreamTokens: async (bearer, resource) => (await server.resolve(bearer, Option(resource))).orUndefined(),
  }
}

/**
 * FastMCP's `AzureProviderConfig`, so a server moving off FastMCP passes the same object, plus
 * every option of the generic provider except `upstream` and `store` (here `tokenStorage`).
 * `tenantId` defaults to `"common"`, and `scopes` to `openid profile email`. When `tenantId` is
 * a tenant's id (a GUID), a sign-in whose id token names another tenant is refused, before
 * `acceptSignIn` runs.
 */
export type AzureProviderConfig = Omit<OAuthProxyConfig, "scopes" | "store" | "upstream"> & {
  clientId: string
  clientSecret: string
  scopes?: ReadonlyArray<string>
  tenantId?: string
  tokenStorage?: TokenStore
}

const TENANT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

const text = (claims: Readonly<Record<string, unknown>>, name: string): Option<string> => {
  const value = claims[name]
  return typeof value === "string" && value !== "" ? Option(value) : Option.none()
}

const azureSession = (tokens: UpstreamTokens): AzureSession => {
  const session = toSession(tokens)
  return {
    ...session,
    oid: text(session.claims, "oid").orUndefined(),
    tid: text(session.claims, "tid").orUndefined(),
    upn: text(session.claims, "preferred_username")
      .orElse(() => text(session.claims, "upn"))
      .orUndefined(),
  }
}

/**
 * Refuses an id token from any tenant but `tenantId`. Microsoft names the tenant twice, in `tid`
 * and in the issuer `https://login.microsoftonline.com/{tid}/v2.0`, and both must match.
 */
const sameTenant =
  (tenantId: string) =>
  (claims: Readonly<Record<string, unknown>>): Option<string> => {
    const tid = text(claims, "tid").map((value) => value.toLowerCase())
    const issuer = text(claims, "iss")
    const matches =
      tid.contains(tenantId.toLowerCase()) &&
      issuer.contains(`https://login.microsoftonline.com/${tid.getOrElse(() => "")}/v2.0`)
    return matches ? Option.none() : Option("This account belongs to another organization.")
  }

/** Sign-in with Microsoft Entra ID (`login.microsoftonline.com/{tenant}/oauth2/v2.0`). */
/**
 * Microsoft compares scope names without regard to case, and may report a Graph scope with its
 * resource, as `https://graph.microsoft.com/Tasks.ReadWrite`, though it was asked for as `Tasks.ReadWrite`.
 */
const graphScopeKey = (scope: string): string => scope.toLowerCase().replace(/^https:\/\/graph\.microsoft\.com\//, "")

export const createAzureProvider = (
  config: AzureProviderConfig,
  platform: Platform,
): OAuthAuthProvider<AzureSession> => {
  const { acceptSignIn, clientId, clientSecret, scopes: configured, tenantId: tenant, tokenStorage, ...shared } = config
  const tenantId = tenant ?? "common"
  const authority = `https://login.microsoftonline.com/${tenantId}/oauth2/v2.0`
  const scopes = configured ?? ["openid", "profile", "email"]
  const tenantCheck = TENANT_ID.test(tenantId)
    ? Option(sameTenant(tenantId))
    : Option.none<ReturnType<typeof sameTenant>>()
  const ownRule = Option(acceptSignIn)
  if (!scopes.includes("openid")) {
    const skipped: ReadonlyArray<string> = [
      ...tenantCheck.fold(
        () => [],
        () => ["the tenant is not checked"],
      ),
      ...ownRule.fold(
        () => [],
        () => ["acceptSignIn never runs"],
      ),
    ]
    ;(config.logger ?? console).warn(
      `[somamcp/oauth] scopes leave out openid, so Microsoft sends no id token: sessions have no oid, tid or upn${skipped.map((s) => `, and ${s}`).join("")}.`,
    )
  }
  const anyRule = tenantCheck.isSome() || ownRule.isSome()
  /** The tenant check first, then the caller's own rule. */
  const refusal: AcceptSignIn = (claims, context) =>
    tenantCheck
      .flatMap((check) => check(claims))
      .fold(
        () =>
          ownRule.fold(
            () => undefined,
            (rule) => rule(claims, context),
          ),
        (reason) => reason,
      )
  return buildProvider(
    {
      ...shared,
      acceptSignIn: anyRule ? refusal : undefined,
      scopes,
      store: tokenStorage,
      subjectClaim: shared.subjectClaim ?? "oid",
      upstream: {
        authorizationEndpoint: `${authority}/authorize`,
        clientId,
        clientSecret,
        name: "Microsoft",
        scopeKey: graphScopeKey,
        tokenEndpoint: `${authority}/token`,
      },
    },
    platform,
    azureSession,
  )
}
