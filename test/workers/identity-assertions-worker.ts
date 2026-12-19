// A Worker whose sign-in server takes identity assertions, on the Durable Object store, for
// identity-assertions.test.ts. Built at module scope, as a real Worker is.
import { env } from "cloudflare:workers"

import { createDurableObjectStore, type OAuthStoreNamespace, OAuthStoreObject } from "../../src/cloudflare/index.js"
import { createServer } from "../../src/index.js"
import { type AccessTokenKey, createOAuthProxyProvider } from "../../src/oauth/index.js"

/** Public keys by URL, and the private key that signs access tokens, all made by the test. */
declare const KEY_SETS: Readonly<Record<string, object>>
declare const ACCESS_KEY: AccessTokenKey

const ISSUER = "https://identity.test/issuers/1"
const CLIENT = "https://claude.ai/confidential"
const PAGES: Readonly<Record<string, object>> = {
  ...KEY_SETS,
  [`${ISSUER}/.well-known/openid-configuration`]: { issuer: ISSUER, jwks_uri: "https://identity.test/keys" },
  [CLIENT]: {
    client_id: CLIENT,
    jwks_uri: "https://claude.ai/keys",
    redirect_uris: ["https://claude.ai/api/mcp/auth_callback"],
    token_endpoint_auth_method: "private_key_jwt",
  },
}

export default createServer({
  auth: createOAuthProxyProvider({
    accessTokenClaims: async ({ claims }) =>
      claims.email === "pat@example.test"
        ? { claims: { roles: ["reader"], sub: "person-7" } }
        : { refuse: "You have no account here." },
    accessTokenKeys: { signing: ACCESS_KEY },
    baseUrl: "https://mcp.test",
    clientIdDocuments: { allow: ["claude.ai"] },
    encryptionKey: "an-encryption-key-of-32-characters!",
    fetch: (url) => Promise.resolve(url in PAGES ? Response.json(PAGES[url]) : new Response(null, { status: 404 })),
    identityAssertions: { trustedIssuers: [{ issuer: ISSUER }] },
    jwtSigningKey: "a-signing-key-of-at-least-32-characters",
    logger: { error: () => {}, warn: () => {} },
    resources: ["https://gateway.test/mcp"],
    scopes: ["openid", "User.Read"],
    store: createDurableObjectStore({ namespace: env.OAUTH_STORE as OAuthStoreNamespace }),
    upstream: {
      authorizationEndpoint: "https://login.example/authorize",
      clientId: "upstream-client",
      clientSecret: "upstream-secret",
      name: "Example",
      tokenEndpoint: "https://login.example/token",
    },
  }),
  enableDashboard: false,
  name: "assertions-worker",
  version: "1.0.0",
})

export { OAuthStoreObject }
