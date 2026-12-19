// The JWT bearer grant inside workerd with no nodejs_compat, on the Durable Object store. Two Workers share
// one object class, as two isolates would, so an assertion used on one is used up on the other.
import { exportJWK, generateKeyPair, importJWK, jwtVerify, SignJWT } from "jose"
import { convertV4MiniflareOptions, Miniflare } from "miniflare"
import { afterAll, beforeAll, describe, expect, it } from "vitest"

import { bundleWorker } from "./harness.js"

const CLIENT = "https://claude.ai/confidential"
const keys = {} as Record<"client" | "issuer", CryptoKey>
let mf: Miniflare

beforeAll(async () => {
  const make = async (name: "client" | "issuer") => {
    const { privateKey, publicKey } = await generateKeyPair("ES256", { extractable: true })
    keys[name] = privateKey
    return { keys: [{ ...(await exportJWK(publicKey)), alg: "ES256", kid: name, use: "sig" }] }
  }
  const access = await exportJWK((await generateKeyPair("ES256", { extractable: true })).privateKey)
  const script = await bundleWorker("./identity-assertions-worker.ts", {
    ACCESS_KEY: JSON.stringify({ ...access, alg: "ES256", kid: "access" }),
    KEY_SETS: JSON.stringify({
      "https://claude.ai/keys": await make("client"),
      "https://identity.test/keys": await make("issuer"),
    }),
  })
  const worker = (name: string, scriptName?: string) => ({
    compatibilityDate: "2026-07-01",
    compatibilityFlags: [],
    durableObjects: { OAUTH_STORE: { className: "OAuthStoreObject", scriptName, useSQLite: true } },
    modules: true,
    name,
    script,
  })
  mf = new Miniflare(convertV4MiniflareOptions({ workers: [worker("a"), worker("b", "a")] }))
  await mf.ready
}, 120_000)

afterAll(async () => {
  await mf?.dispose()
})

const send = async (name: "a" | "b", path: string, fields?: Record<string, string>) => {
  const worker = (await mf.getWorker(name)) as unknown as { fetch: (url: string, init?: unknown) => Promise<Response> }
  const body = fields && new URLSearchParams(fields).toString()
  const headers = { "content-type": "application/x-www-form-urlencoded" }
  const res = await worker.fetch(
    `https://mcp.test${path}`,
    body === undefined ? undefined : { body, headers, method: "POST" },
  )
  return { body: (await res.json()) as Record<string, unknown>, status: res.status }
}

const sign = (name: "client" | "issuer", typ: string, claims: Record<string, unknown>) => {
  const now = Math.floor(Date.now() / 1000)
  return new SignJWT({ aud: "https://mcp.test", exp: now + 120, iat: now, jti: crypto.randomUUID(), ...claims })
    .setProtectedHeader({ alg: "ES256", kid: name, typ })
    .sign(keys[name])
}

const identity = (email = "pat@example.test") =>
  sign("issuer", "oauth-id-jag+jwt", {
    client_id: CLIENT,
    email,
    iss: "https://identity.test/issuers/1",
    sub: "opaque",
  })

const exchange = async (name: "a" | "b", assertion: string) =>
  send(name, "/oauth/token", {
    assertion,
    client_assertion: await sign("client", "client-authentication+jwt", { iss: CLIENT, sub: CLIENT }),
    client_assertion_type: "urn:ietf:params:oauth:client-assertion-type:jwt-bearer",
    client_id: CLIENT,
    grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
    resource: "https://gateway.test/mcp",
  })

describe("an identity assertion in workerd", () => {
  it("gets a token that verifies against the published keys", async () => {
    const { body, status } = await exchange("a", await identity())
    expect([status, Object.keys(body).sort()]).toEqual([200, ["access_token", "expires_in", "scope", "token_type"]])
    const jwks = (await send("b", "/.well-known/jwks.json")).body.keys as object[]
    const { payload } = await jwtVerify(String(body.access_token), await importJWK(jwks[0] as never, "ES256"))
    expect(payload).toMatchObject({
      aud: "https://gateway.test/mcp",
      roles: ["reader"],
      scope: "User.Read",
      sub: "person-7",
    })
  })

  it("works once across both Workers, in turn and at the same moment", async () => {
    const used = await identity()
    expect((await exchange("a", used)).status).toBe(200)
    expect((await exchange("b", used)).body.error).toBe("invalid_grant")
    const raced = await identity()
    const answers = await Promise.all(Array.from({ length: 8 }, (_, i) => exchange(i % 2 === 0 ? "a" : "b", raced)))
    expect(answers.filter(({ status }) => status === 200)).toHaveLength(1)
  })

  it("is refused for someone the app doesn't know", async () => {
    expect((await exchange("a", await identity("sam@example.test"))).body.error).toBe("access_denied")
  })
})
