// A Worker that checks a client_assertion, for client-authentication.test.ts. All of it is built at module
// scope, as a server is, so anything that needs a request before one comes fails the deploy.
import { createClientAuthentication } from "../../src/oauth/clientAuthentication.js"
import { toWireError } from "../../src/oauth/errors.js"
import { createRecords } from "../../src/oauth/records.js"
import { createRemoteCache } from "../../src/oauth/remoteCache.js"
import { createKeyedStore } from "../../src/oauth/stores/keyed.js"
import { createMemoryStore } from "../../src/oauth/stores/memory.js"

declare const KEYS: ReadonlyArray<Record<string, unknown>>

const CLIENT = "https://client.test/document"
const logger = { error: () => {}, warn: () => {} }
const records = createRecords(createKeyedStore(createMemoryStore(), "a-key-of-at-least-32-characters-long"))
const cache = createRemoteCache(
  // A host that never answers, for a client whose keys are there.
  (url) => (url.endsWith("/slow") ? new Promise(() => {}) : Promise.resolve(Response.json({ keys: KEYS }))),
  records,
  logger,
)
const { authenticate } = createClientAuthentication(
  { issuer: "https://mcp.test", takesKeysFrom: () => true, timeoutMs: 300 },
  cache,
  records,
  logger,
)

export default {
  fetch: async (request: Request): Promise<Response> => {
    const form = new URLSearchParams(await request.text())
    const proved = await authenticate(
      {
        authMethods: ["private_key_jwt"],
        clientId: CLIENT,
        grantTypes: [],
        jwksUri: `https://client.test${new URL(request.url).pathname}`,
        redirectUris: [],
      },
      { assertion: form.get("client_assertion") ?? "", type: form.get("client_assertion_type") ?? "" },
    )
    return proved.fold(
      (problem) => new Response(toWireError(problem).code, { status: toWireError(problem).status }),
      () => new Response("ok"),
    )
  },
}
