// A Worker with the OAuth server from somamcp/oauth, for oauth.test.ts. Everything is built at
// module scope, as a real Worker does, where workerd refuses timers and random values: a
// provider that touched either would fail to load.
import type { ExecutionContext } from "hono"
import { z } from "zod"

import { createServer } from "../../src/index.js"
import {
  createAzureProvider,
  createMemoryStore,
  createOAuthProxyProvider,
  type SignInContext,
} from "../../src/oauth/index.js"

/** The provider's token endpoint: a code gets the first tokens, a refresh the next ones. */
const upstream = async (_url: string, init: RequestInit): Promise<Response> => {
  const body = new URLSearchParams(String(init.body))
  const refreshed = body.get("grant_type") === "refresh_token"
  return Response.json({
    access_token: refreshed ? "upstream-2" : "upstream-1",
    expires_in: 3600,
    refresh_token: refreshed ? "upstream-refresh-2" : "upstream-refresh-1",
    scope: "User.Read",
    token_type: "Bearer",
  })
}

const auth = createOAuthProxyProvider({
  allowedRedirectUriPatterns: ["https://claude.ai/*"],
  baseUrl: "https://mcp.test",
  encryptionKey: "an-encryption-key-of-32-characters!",
  fetch: upstream,
  jwtSigningKey: "a-signing-key-of-at-least-32-characters",
  logger: { error: () => {}, warn: () => {} },
  scopes: ["offline_access", "User.Read"],
  store: createMemoryStore(),
  upstream: {
    authorizationEndpoint: "https://login.example/authorize",
    clientId: "upstream-client",
    clientSecret: "upstream-secret",
    name: "Example",
    tokenEndpoint: "https://login.example/token",
  },
})

/** A sign-in server for two MCP servers; gateway.test serves it, and check.test asks it about tokens. */
const gatewayAuth = createOAuthProxyProvider({
  allowedRedirectUriPatterns: ["https://claude.ai/*"],
  baseUrl: "https://gateway.test",
  consentRequired: false,
  encryptionKey: "an-encryption-key-of-32-characters!",
  fetch: upstream,
  jwtSigningKey: "a-signing-key-of-at-least-32-characters",
  logger: { error: () => {}, warn: () => {} },
  resources: ["https://a.test/mcp", "https://b.test/mcp"],
  scopes: ["offline_access", "User.Read"],
  store: createMemoryStore(),
  upstream: {
    authorizationEndpoint: "https://login.example/authorize",
    clientId: "upstream-client",
    clientSecret: "upstream-secret",
    name: "Example",
    tokenEndpoint: "https://login.example/token",
  },
})
const gateway = createServer({ auth: gatewayAuth, enableDashboard: false, name: "gateway-worker", version: "1.0.0" })

/** What an MCP server would ask the sign-in server: whose token is this, for `resource`? */
const check = async (request: Request): Promise<Response> => {
  const params = new URL(request.url).searchParams
  const tokens = await gatewayAuth.upstreamTokens(params.get("token") ?? "", params.get("resource") ?? undefined)
  return Response.json({ upstream: tokens?.accessToken ?? null })
}

/**
 * A sign-in server that asks an account registry. The provider's code and refresh token carry the
 * account's name, which comes back as the id token's `sub`.
 */
const accounts = new Map<string, string>()
const asked: Array<Pick<SignInContext, "clientId" | "resource"> & { accessToken: string; sub: unknown }> = []
const unsigned = (claims: object): string => `${btoa("{}")}.${btoa(JSON.stringify(claims))}.x`.replace(/=/g, "")
const registryAuth = createOAuthProxyProvider({
  acceptSignIn: async ({ sub }, { clientId, resource, tokens }) => {
    asked.push({ accessToken: tokens.accessToken, clientId, resource, sub })
    await new Promise((done) => setTimeout(done, 5))
    const status = accounts.get(String(sub))
    if (status === "unreachable") throw new Error("The registry did not answer.")
    return status === "active" ? undefined : "This account is not active."
  },
  allowedRedirectUriPatterns: ["https://claude.ai/*"],
  baseUrl: "https://registry.test",
  consentRequired: false,
  encryptionKey: "an-encryption-key-of-32-characters!",
  fetch: async (_url, init) => {
    const body = new URLSearchParams(String(init.body))
    const account = body.get("code") ?? body.get("refresh_token") ?? ""
    return Response.json({
      access_token: `upstream-${account}`,
      id_token: unsigned({ sub: account }),
      refresh_token: account,
    })
  },
  jwtSigningKey: "a-signing-key-of-at-least-32-characters",
  logger: { error: () => {}, warn: () => {} },
  resources: ["https://a.test/mcp", "https://b.test/mcp"],
  scopes: ["openid"],
  store: createMemoryStore(),
  upstream: {
    authorizationEndpoint: "https://login.example/authorize",
    clientId: "upstream-client",
    clientSecret: "upstream-secret",
    name: "Example",
    tokenEndpoint: "https://login.example/token",
  },
})
const registry = createServer({ auth: registryAuth, enableDashboard: false, name: "registry-worker", version: "1.0.0" })

/** A sign-in server that has people connect a vendor account before the client gets its code. */
const connected = new Set<string>()
const stepAuth = createOAuthProxyProvider({
  afterSignIn: async ({ claims, transactionId }) => {
    await new Promise((done) => setTimeout(done, 5))
    return connected.has(String(claims.sub))
      ? undefined
      : Response.redirect(`https://vendor.example/authorize?${new URLSearchParams({ state: transactionId })}`)
  },
  allowedRedirectUriPatterns: ["https://claude.ai/*"],
  baseUrl: "https://steps.test",
  consentRequired: false,
  encryptionKey: "an-encryption-key-of-32-characters!",
  fetch: async () => Response.json({ access_token: "upstream-1", id_token: unsigned({ sub: "avery" }) }),
  jwtSigningKey: "a-signing-key-of-at-least-32-characters",
  logger: { error: () => {}, warn: () => {} },
  scopes: ["openid"],
  store: createMemoryStore(),
  upstream: {
    authorizationEndpoint: "https://login.example/authorize",
    clientId: "upstream-client",
    clientSecret: "upstream-secret",
    name: "Example",
    tokenEndpoint: "https://login.example/token",
  },
})
const steps = createServer({ auth: stepAuth, enableDashboard: false, name: "steps-worker", version: "1.0.0" })
steps.addRoute({
  handler: async (c) => {
    const step = await stepAuth.pausedSignIn(c.req.raw, c.req.query("state") ?? "")
    if (step === undefined) return new Response("Not your sign-in.", { status: 400 })
    connected.add(String(step.claims.sub))
    return Response.redirect(step.resumeUrl)
  },
  method: "GET",
  path: "/connect/callback",
  protected: false,
})

/** Sets an account's status when the request names one, and answers with what `acceptSignIn` was asked. */
const manage = (request: Request): Response => {
  const params = new URL(request.url).searchParams
  if (params.has("account")) accounts.set(params.get("account") ?? "", params.get("status") ?? "")
  return Response.json(asked)
}

// Built here too, so its construction meets the same module-scope rules; host azure.test serves it.
const azure = createServer({
  auth: createAzureProvider({
    baseUrl: "https://azure.test",
    clientId: "azure-client",
    clientSecret: "azure-secret",
    encryptionKey: "an-encryption-key-of-32-characters!",
    jwtSigningKey: "a-signing-key-of-at-least-32-characters",
    logger: { error: () => {}, warn: () => {} },
    scopes: ["openid", "offline_access", "User.Read"],
    tenantId: "contoso",
    tokenStorage: createMemoryStore(),
  }),
  enableDashboard: false,
  name: "azure-worker",
  version: "1.0.0",
})

/** A sign-in server that takes clients by their document, from this Worker's own stand-in for claude.ai. */
const CLIENT_DOCUMENT = "https://claude.ai/oauth/mcp-oauth-client-metadata"
const documentAuth = createOAuthProxyProvider({
  allowedRedirectUriPatterns: ["https://claude.ai/*"],
  baseUrl: "https://documents.test",
  clientIdDocuments: { allow: ["claude.ai"] },
  consentRequired: false,
  encryptionKey: "an-encryption-key-of-32-characters!",
  fetch: (url, init) =>
    url === CLIENT_DOCUMENT
      ? Promise.resolve(
          Response.json(
            { client_id: url, client_name: "Claude", redirect_uris: ["https://claude.ai/api/mcp/auth_callback"] },
            { headers: { "cache-control": "public, max-age=300" } },
          ),
        )
      : url.startsWith("https://claude.ai/")
        ? // A host that never answers, and a fetch that doesn't heed its signal.
          new Promise<Response>(() => {})
        : upstream(url, init),
  jwtSigningKey: "a-signing-key-of-at-least-32-characters",
  logger: { error: () => {}, warn: () => {} },
  scopes: ["offline_access", "User.Read"],
  store: createMemoryStore(),
  upstream: {
    authorizationEndpoint: "https://login.example/authorize",
    clientId: "upstream-client",
    clientSecret: "upstream-secret",
    name: "Example",
    tokenEndpoint: "https://login.example/token",
  },
})
const documents = createServer({
  auth: documentAuth,
  enableDashboard: false,
  name: "documents-worker",
  version: "1.0.0",
})

const server = createServer({ auth, enableDashboard: false, name: "oauth-worker", version: "1.0.0" })

server.addTool({
  description: "The upstream token behind this session",
  execute: async (_args, context) => `upstream: ${context.session?.accessToken ?? "none"}`,
  name: "whoami",
  parameters: z.object({}),
})

export default {
  fetch: (request: Request, env: object, ctx: ExecutionContext) => {
    const { host } = new URL(request.url)
    if (host === "check.test") return check(request)
    if (host === "accounts.test") return manage(request)
    if (host === "documents.test") return documents.fetch(request, env, ctx)
    if (host === "steps.test") return steps.fetch(request, env, ctx)
    if (host === "registry.test") return registry.fetch(request, env, ctx)
    if (host === "gateway.test") return gateway.fetch(request, env, ctx)
    return (host === "azure.test" ? azure : server).fetch(request, env, ctx)
  },
}
