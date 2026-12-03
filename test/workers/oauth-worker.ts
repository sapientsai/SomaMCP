// A Worker with the OAuth server from somamcp/oauth, for oauth.test.ts. Everything is built at
// module scope, as a real Worker does, where workerd refuses timers and random values: a
// provider that touched either would fail to load.
import type { ExecutionContext } from "hono"
import { z } from "zod"

import { createServer } from "../../src/index.js"
import { createAzureProvider, createMemoryStore, createOAuthProxyProvider } from "../../src/oauth/index.js"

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

const server = createServer({ auth, enableDashboard: false, name: "oauth-worker", version: "1.0.0" })

server.addTool({
  description: "The upstream token behind this session",
  execute: async (_args, context) => `upstream: ${context.session?.accessToken ?? "none"}`,
  name: "whoami",
  parameters: z.object({}),
})

export default {
  fetch: (request: Request, env: object, ctx: ExecutionContext) =>
    (new URL(request.url).host === "azure.test" ? azure : server).fetch(request, env, ctx),
}
