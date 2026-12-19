// A Worker whose sign-in server signs access tokens with keys of its own, for oauth-keys.test.ts. Built at
// module scope, where workerd refuses crypto work: a key imported too early would fail to load.
import type { ExecutionContext } from "hono"

import { createServer } from "../../src/index.js"
import { type AccessTokenKeys, createMemoryStore, createOAuthProxyProvider } from "../../src/oauth/index.js"

/** Put here by the test, which makes the keys. */
declare const ACCESS_TOKEN_KEYS: Readonly<Record<string, AccessTokenKeys>>

const unsigned = (claims: object): string => `${btoa("{}")}.${btoa(JSON.stringify(claims))}.x`.replace(/=/g, "")

/** One server for each algorithm, at `https://<name>.test`. */
const servers = new Map(
  Object.entries(ACCESS_TOKEN_KEYS).map(([name, accessTokenKeys]) => {
    const auth = createOAuthProxyProvider({
      accessTokenClaims: async (user) => {
        await new Promise((done) => setTimeout(done, 5))
        return { claims: { roles: ["editor"], sub: `dir-${String(user.claims.sub)}` } }
      },
      accessTokenKeys,
      allowedRedirectUriPatterns: ["https://claude.ai/*"],
      baseUrl: `https://${name}.test`,
      consentRequired: false,
      encryptionKey: "an-encryption-key-of-32-characters!",
      fetch: async () =>
        Response.json({ access_token: "upstream", id_token: unsigned({ sub: "avery" }), refresh_token: "r" }),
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
    const server = createServer({ auth, enableDashboard: false, name, version: "1.0.0" })
    server.addRoute({ handler: (c) => c.text("in"), method: "GET", path: "/private", protected: true })
    return [`${name}.test`, server] as [string, typeof server]
  }),
)

export default {
  fetch: (request: Request, env: object, ctx: ExecutionContext) =>
    servers.get(new URL(request.url).host)?.fetch(request, env, ctx) ?? new Response(null, { status: 404 }),
}
