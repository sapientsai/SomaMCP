// accessTokenKeys inside workerd with no nodejs_compat: sign-ins whose access tokens are checked out here
// against the JWKS the Worker serves, as a gateway would.
import { createHash, randomBytes } from "node:crypto"

import { createLocalJWKSet, decodeProtectedHeader, jwtVerify } from "jose"
import type { Miniflare } from "miniflare"
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest"

import { bundleWorker, startWorkerd } from "./harness.js"

const CALLBACK = "https://claude.ai/api/mcp/auth_callback"

let mf: Miniflare

const privateJwk = async (params: EcKeyGenParams | RsaHashedKeyGenParams): Promise<JsonWebKey> => {
  const pair = (await crypto.subtle.generateKey(params, true, ["sign", "verify"])) as CryptoKeyPair
  return crypto.subtle.exportKey("jwk", pair.privateKey)
}
const EC = { name: "ECDSA", namedCurve: "P-256" }
const RSA = {
  hash: "SHA-256",
  modulusLength: 2048,
  name: "RSASSA-PKCS1-v1_5",
  publicExponent: new Uint8Array([1, 0, 1]),
}

beforeAll(async () => {
  const [first, second, rsa] = await Promise.all([privateJwk(EC), privateJwk(EC), privateJwk(RSA)])
  const ec = { ...first, alg: "ES256", kid: "ec" }
  const next = { ...second, alg: "ES256", kid: "next" }
  const deployments = [
    { host: "es256.test", keys: { signing: ec }, name: "es256" },
    { host: "rs256.test", keys: { signing: { ...rsa, alg: "RS256", kid: "rsa" } }, name: "rs256" },
    { host: "rolling.test", keys: { published: [ec], signing: next }, name: "es256" },
    { host: "rolled.test", keys: { signing: next }, name: "es256" },
    { host: "mismatched.test", keys: { signing: { ...ec, d: next.d } }, name: "es256" },
  ]
  mf = await startWorkerd(await bundleWorker("./oauth-keys-worker.ts", { DEPLOYMENTS: JSON.stringify(deployments) }))
}, 120_000)

afterAll(async () => {
  await mf?.dispose()
})

const hookAnswers = async (answer: "claims" | "refuse" | "throw"): Promise<void> => {
  await mf.dispatchFetch(`https://hook.test/?answer=${answer}`)
}
afterEach(() => hookAnswers("claims"))

type Pair = { access_token: string; refresh_token: string }
type Refusal = { error: string; error_description: string }

const at = (host: string) => {
  const send = async (path: string, init: RequestInit = {}): Promise<Response> =>
    (await mf.dispatchFetch(`https://${host}.test${path}`, { ...init, redirect: "manual" } as never)) as never
  const post = (fields: Record<string, string>): Promise<Response> =>
    send("/oauth/token", {
      body: new URLSearchParams(fields).toString(),
      headers: { "content-type": "application/x-www-form-urlencoded" },
      method: "POST",
    })
  const locationOf = (response: Response): URL => new URL(response.headers.get("location") ?? "about:blank")

  /** Registers and signs in, up to the code. */
  const signIn = async () => {
    const registered = await send("/oauth/register", {
      body: JSON.stringify({ redirect_uris: [CALLBACK] }),
      headers: { "content-type": "application/json" },
      method: "POST",
    })
    const { client_id } = (await registered.json()) as { client_id: string }
    const verifier = randomBytes(32).toString("base64url")
    const provider = locationOf(
      await send(
        `/oauth/authorize?${new URLSearchParams({
          client_id,
          code_challenge: createHash("sha256").update(verifier).digest("base64url"),
          code_challenge_method: "S256",
          redirect_uri: CALLBACK,
          response_type: "code",
        })}`,
      ),
    )
    const back = locationOf(await send(`/oauth/callback?code=c&state=${provider.searchParams.get("state") ?? ""}`))
    return {
      client_id,
      code: back.searchParams.get("code") ?? "",
      code_verifier: verifier,
      grant_type: "authorization_code",
    }
  }
  const refresh = (client_id: string, refresh_token: string): Promise<Response> =>
    post({ client_id, grant_type: "refresh_token", refresh_token })
  /** The status of a page that needs the token. */
  const visit = async (token: string): Promise<number> =>
    (await send("/private", { headers: { authorization: `Bearer ${token}` } })).status
  const jwks = async () => {
    const metadata = (await (await send("/.well-known/oauth-authorization-server")).json()) as { jwks_uri: string }
    return createLocalJWKSet((await (await send(new URL(metadata.jwks_uri).pathname)).json()) as never)
  }
  return { jwks, post, refresh, signIn, visit }
}

describe.each(["es256", "rs256"])("accessTokenKeys in workerd, %s", (name) => {
  const base = `https://${name}.test`

  it("signs in, and the token verifies against the JWKS it serves, now and after a refresh", async () => {
    const { jwks, post, refresh, signIn, visit } = at(name)
    const request = await signIn()
    const issued = await post(request)
    expect(issued.status).toBe(200)
    const first = (await issued.json()) as Pair

    const keys = await jwks()
    const verified = (token: string) => jwtVerify(token, keys, { audience: base, issuer: base })
    const { payload, protectedHeader } = await verified(first.access_token)
    expect(protectedHeader).toMatchObject({ alg: name.toUpperCase(), typ: "at+jwt" })
    expect(payload).toMatchObject({ roles: ["editor"], sub: "dir-avery" })
    await expect(verified(first.refresh_token)).rejects.toThrow()

    const second = (await (await refresh(request.client_id, first.refresh_token)).json()) as Pair
    await expect(verified(second.access_token)).resolves.toBeDefined()

    // The Worker checks its own token too, and refuses one altered on the way.
    expect(await visit(second.access_token)).toBe(200)
    const [header, , signature] = second.access_token.split(".")
    const forged = Buffer.from(JSON.stringify({ ...payload, roles: ["admin"] })).toString("base64url")
    expect(await visit(`${header}.${forged}.${signature}`)).toBe(401)
  })
})

describe("in workerd, accessTokenKeys", () => {
  it("accepts the old key's tokens during a rollover, and not once it is gone", async () => {
    const { post, signIn } = at("es256")
    const request = await signIn()
    const old = (await (await post(request)).json()) as Pair
    expect(await at("rolling").visit(old.access_token)).toBe(200)
    expect(await at("rolled").visit(old.access_token)).toBe(401)
    const next = (await (await at("rolling").refresh(request.client_id, old.refresh_token)).json()) as Pair
    expect(decodeProtectedHeader(next.access_token).kid).toBe("next")
    expect(await at("rolled").visit(next.access_token)).toBe(200)
  })

  it("issues nothing with a private key that doesn't match, and leaves the code usable", async () => {
    const { post, signIn } = at("es256")
    const request = await signIn()
    const failed = await at("mismatched").post(request)
    expect([failed.status, ((await failed.json()) as Refusal).error]).toEqual([503, "server_error"])
    expect((await post(request)).status).toBe(200)
  })

  it("keeps the code and the session when the claims hook throws, and ends them when it refuses", async () => {
    const { post, refresh, signIn } = at("es256")
    const request = await signIn()
    await hookAnswers("throw")
    expect((await post(request)).status).toBe(503)
    await hookAnswers("claims")
    const pair = (await (await post(request)).json()) as Pair
    await hookAnswers("throw")
    expect((await refresh(request.client_id, pair.refresh_token)).status).toBe(503)
    await hookAnswers("refuse")
    const refused = await refresh(request.client_id, pair.refresh_token)
    expect(await refused.json()).toEqual({ error: "invalid_grant", error_description: "No seat." })
    await hookAnswers("claims")
    expect((await refresh(request.client_id, pair.refresh_token)).status).toBe(400)
  })
})
