// private_key_jwt inside workerd with no nodejs_compat: jose, the key cache and the one-time use.
import { exportJWK, generateKeyPair, SignJWT } from "jose"
import type { Miniflare } from "miniflare"
import { afterAll, beforeAll, describe, expect, it } from "vitest"

import { bundleWorker, startWorkerd } from "./harness.js"

const CLIENT = "https://client.test/document"
const signers = {} as Record<"ES256" | "RS256", CryptoKey>
let mf: Miniflare

beforeAll(async () => {
  const keys = await Promise.all(
    (["ES256", "RS256"] as const).map(async (alg) => {
      const { privateKey, publicKey } = await generateKeyPair(alg, { extractable: true })
      signers[alg] = privateKey
      return { ...(await exportJWK(publicKey)), alg, kid: alg, use: "sig" }
    }),
  )
  mf = await startWorkerd(await bundleWorker("./client-authentication-worker.ts", { KEYS: JSON.stringify(keys) }))
}, 120_000)

afterAll(async () => {
  await mf?.dispose()
})

const sign = (alg: "ES256" | "RS256", claims: Record<string, unknown> = {}): Promise<string> => {
  const now = Math.floor(Date.now() / 1000)
  return new SignJWT({
    aud: "https://mcp.test",
    exp: now + 150,
    iat: now,
    iss: CLIENT,
    jti: crypto.randomUUID(),
    sub: CLIENT,
    ...claims,
  })
    .setProtectedHeader({ alg, kid: alg, typ: "client-authentication+jwt" })
    .sign(signers[alg])
}

const send = async (assertion: string, path = "/keys"): Promise<string> => {
  const body = new URLSearchParams({
    client_assertion: assertion,
    client_assertion_type: "urn:ietf:params:oauth:client-assertion-type:jwt-bearer",
  })
  const res = await mf.dispatchFetch(`https://worker.test${path}`, { body: body.toString(), method: "POST" })
  return `${res.status} ${await res.text()}`
}

describe("private_key_jwt in workerd", () => {
  it.each(["ES256", "RS256"] as const)("takes %s once, over two requests and at the same moment", async (alg) => {
    const assertion = await sign(alg)
    expect(await send(assertion)).toBe("200 ok")
    expect(await send(assertion)).toBe("400 invalid_client")
    const raced = await sign(alg)
    const answers = await Promise.all(Array.from({ length: 6 }, () => send(raced)))
    expect(answers.filter((answer) => answer === "200 ok")).toHaveLength(1)
  })

  it("refuses another audience, and gives up on keys that never come", async () => {
    expect(await send(await sign("ES256", { aud: "https://other.test" }))).toBe("400 invalid_client")
    expect(await send(await sign("ES256"), "/slow")).toBe("503 server_error")
  })
})
