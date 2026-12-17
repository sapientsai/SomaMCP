// Two Workers in one script, for resource-server.test.ts: the sign-in server (auth.test), and an MCP
// server on a host of its own that trusts it. The MCP server asks through a service binding to the
// sign-in server's `Tokens` entrypoint, which no public URL reaches. It holds no signing key.
import { env, WorkerEntrypoint } from "cloudflare:workers"
import type { ExecutionContext } from "hono"
import { z } from "zod"

import { createServer } from "../../src/index.js"
import {
  createMemoryStore,
  createOAuthProxyProvider,
  createResourceServerProvider,
  type OAuthSession,
} from "../../src/oauth/index.js"

const unsigned = (claims: object): string => `${btoa("{}")}.${btoa(JSON.stringify(claims))}.x`.replace(/=/g, "")

const auth = createOAuthProxyProvider({
  allowedRedirectUriPatterns: ["https://claude.ai/*"],
  baseUrl: "https://auth.test",
  consentRequired: false,
  encryptionKey: "an-encryption-key-of-32-characters!",
  fetch: async () =>
    Response.json({ access_token: "upstream-1", id_token: unsigned({ sub: "avery" }), refresh_token: "r" }),
  jwtSigningKey: "a-signing-key-of-at-least-32-characters",
  logger: { error: () => {}, warn: () => {} },
  resources: ["https://notes.test/mcp", "https://calendar.test/mcp"],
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
const authServer = createServer({ auth, enableDashboard: false, name: "auth", version: "1.0.0" })

/** Who is suspended. A real sign-in server would ask its account registry. */
const suspended = new Set<string>()

type Account = { scopes: ReadonlyArray<string>; sub: string; vendorToken: string }

/** What the MCP servers may ask, over the service binding alone. */
export class Tokens extends WorkerEntrypoint {
  async check(token: string, resource: string): Promise<Account | undefined> {
    const session = await auth.sessionFor(token, resource)
    const sub = String(session?.claims.sub)
    if (session === undefined || suspended.has(sub)) return undefined
    return { scopes: session.scopes, sub, vendorToken: `vendor-${sub}` }
  }

  async revoke(sub: string): Promise<void> {
    await auth.revokeUser(sub)
  }

  suspend(sub: string): void {
    suspended.add(sub)
  }
}

type AuthBinding = { [K in "check" | "revoke" | "suspend"]: Tokens[K] }

/** The MCP server at `host`, which knows the sign-in server only by its URL and the binding. */
const mcpServer = (host: string) => {
  const server = createServer<Account>({
    auth: createResourceServerProvider<Account>({
      authorizationServer: "https://auth.test",
      baseUrl: `https://${host}`,
      logger: { error: () => {} },
      verify: (token, resource) => (env.AUTH as AuthBinding).check(token, resource),
    }),
    enableDashboard: false,
    name: host,
    version: "1.0.0",
  })
  server.addTool({
    execute: async (_args, { session }) => `${session?.sub ?? "nobody"} with ${session?.vendorToken ?? "nothing"}`,
    name: "whoami",
    parameters: z.object({}),
  })
  return server
}
const notes = mcpServer("notes.test")
const calendar = mcpServer("calendar.test")

// Only for the test: stands in for an operator.
const operate = async (request: Request): Promise<Response> => {
  const { pathname, searchParams } = new URL(request.url)
  const binding = env.AUTH as AuthBinding
  const sub = searchParams.get("sub") ?? ""
  await (pathname === "/suspend" ? binding.suspend(sub) : binding.revoke(sub))
  return new Response("ok")
}

export default {
  fetch: (request: Request, bindings: object, ctx: ExecutionContext) => {
    const { host } = new URL(request.url)
    if (host === "operator.test") return operate(request)
    if (host === "notes.test") return notes.fetch(request, bindings, ctx)
    if (host === "calendar.test") return calendar.fetch(request, bindings, ctx)
    return authServer.fetch(request, bindings, ctx)
  },
}
