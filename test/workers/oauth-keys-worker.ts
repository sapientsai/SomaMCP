// Workers' sign-in servers that sign access tokens with keys of their own, for oauth-keys.test.ts. Built at
// module scope, where workerd refuses crypto work: a key imported too early would fail to load.
import type { ExecutionContext } from "hono"

import { createServer } from "../../src/index.js"
import { type AccessTokenKeys, createMemoryStore, createOAuthProxyProvider } from "../../src/oauth/index.js"

/** One server for each host. Those with the same `name` are one sign-in server before and after a change of keys. */
type Deployment = { host: string; keys: AccessTokenKeys; name: string }

/** Put here by the test, which makes the keys. */
declare const DEPLOYMENTS: ReadonlyArray<Deployment>

const unsigned = (claims: object): string => `${btoa("{}")}.${btoa(JSON.stringify(claims))}.x`.replace(/=/g, "")

/** What the claims hook does next, set through `https://hook.test/?answer=...`. */
const hook = { answer: "claims" }

const stores = new Map(DEPLOYMENTS.map(({ name }) => [name, createMemoryStore()]))

const servers = new Map<string, ReturnType<typeof createServer>>(
  DEPLOYMENTS.map(({ host, keys, name }) => {
    const auth = createOAuthProxyProvider({
      accessTokenClaims: async (user) => {
        await new Promise((done) => setTimeout(done, 5))
        if (hook.answer === "throw") throw new Error("The directory did not answer.")
        if (hook.answer === "refuse") return { refuse: "No seat." }
        return { claims: { roles: ["editor"], sub: `dir-${String(user.claims.sub)}` } }
      },
      accessTokenKeys: keys,
      allowedRedirectUriPatterns: ["https://claude.ai/*"],
      baseUrl: `https://${name}.test`,
      consentRequired: false,
      encryptionKey: "an-encryption-key-of-32-characters!",
      fetch: async () =>
        Response.json({ access_token: "upstream", id_token: unsigned({ sub: "avery" }), refresh_token: "r" }),
      jwtSigningKey: "a-signing-key-of-at-least-32-characters",
      logger: { error: () => {}, warn: () => {} },
      scopes: ["openid"],
      store: stores.get(name) ?? createMemoryStore(),
      upstream: {
        authorizationEndpoint: "https://login.example/authorize",
        clientId: "upstream-client",
        clientSecret: "upstream-secret",
        name: "Example",
        tokenEndpoint: "https://login.example/token",
      },
    })
    const server = createServer({ auth, enableDashboard: false, name, version: "1.0.0" })
    server.addRoute({ handler: (c) => c.text("in"), method: "GET", path: "/private", protected: true })
    return [host, server]
  }),
)

export default {
  fetch: (request: Request, env: object, ctx: ExecutionContext) => {
    const url = new URL(request.url)
    if (url.host === "hook.test") {
      hook.answer = url.searchParams.get("answer") ?? "claims"
      return new Response(null, { status: 204 })
    }
    return servers.get(url.host)?.fetch(request, env, ctx) ?? new Response(null, { status: 404 })
  },
}
