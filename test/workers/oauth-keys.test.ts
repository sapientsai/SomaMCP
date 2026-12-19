// accessTokenKeys inside workerd with no nodejs_compat: a sign-in whose access token is checked out here
// against the JWKS the Worker serves, as a gateway would.
import { createHash, randomBytes } from "node:crypto"

import { createLocalJWKSet, jwtVerify } from "jose"
import type { Miniflare } from "miniflare"
import { afterAll, beforeAll, describe, expect, it } from "vitest"

import { bundleWorker, startWorkerd } from "./harness.js"

const CALLBACK = "https://claude.ai/api/mcp/auth_callback"

let mf: Miniflare

const privateJwk = async (params: EcKeyGenParams | RsaHashedKeyGenParams): Promise<JsonWebKey> => {
  const pair = (await crypto.subtle.generateKey(params, true, ["sign", "verify"])) as CryptoKeyPair
  return crypto.subtle.exportKey("jwk", pair.privateKey)
}

beforeAll(async () => {
  const [ec, rsa] = await Promise.all([
    privateJwk({ name: "ECDSA", namedCurve: "P-256" }),
    privateJwk({
      hash: "SHA-256",
      modulusLength: 2048,
      name: "RSASSA-PKCS1-v1_5",
      publicExponent: new Uint8Array([1, 0, 1]),
    }),
  ])
  const keys = {
    es256: { signing: { ...ec, alg: "ES256", kid: "ec" } },
    rs256: { signing: { ...rsa, alg: "RS256", kid: "rsa" } },
  }
  mf = await startWorkerd(await bundleWorker("./oauth-keys-worker.ts", { ACCESS_TOKEN_KEYS: JSON.stringify(keys) }))
}, 120_000)

afterAll(async () => {
  await mf?.dispose()
})

describe.each(["es256", "rs256"])("accessTokenKeys in workerd, %s", (name) => {
  const base = `https://${name}.test`
  const send = async (path: string, init: RequestInit = {}): Promise<Response> =>
    (await mf.dispatchFetch(`${base}${path}`, { ...init, redirect: "manual" } as never)) as unknown as Response
  const post = (fields: Record<string, string>): RequestInit => ({
    body: new URLSearchParams(fields).toString(),
    headers: { "content-type": "application/x-www-form-urlencoded" },
    method: "POST",
  })
  const locationOf = (response: Response): URL => new URL(response.headers.get("location") ?? "about:blank")

  it("signs in, and the token verifies against the JWKS it serves, now and after a refresh", async () => {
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
    const code = back.searchParams.get("code") ?? ""
    const issued = await send(
      "/oauth/token",
      post({ client_id, code, code_verifier: verifier, grant_type: "authorization_code" }),
    )
    expect(issued.status).toBe(200)
    const first = (await issued.json()) as { access_token: string; refresh_token: string }

    const metadata = (await (await send("/.well-known/oauth-authorization-server")).json()) as { jwks_uri: string }
    const jwks = (await (await send(new URL(metadata.jwks_uri).pathname)).json()) as never
    const verified = (token: string) => jwtVerify(token, createLocalJWKSet(jwks), { audience: base, issuer: base })
    const { payload, protectedHeader } = await verified(first.access_token)
    expect(protectedHeader).toMatchObject({ alg: name.toUpperCase(), typ: "at+jwt" })
    expect(payload).toMatchObject({ roles: ["editor"], sub: "dir-avery" })
    await expect(verified(first.refresh_token)).rejects.toThrow()

    const refreshed = await send(
      "/oauth/token",
      post({ client_id, grant_type: "refresh_token", refresh_token: first.refresh_token }),
    )
    const second = (await refreshed.json()) as { access_token: string }
    await expect(verified(second.access_token)).resolves.toBeDefined()

    // The Worker checks its own token too, and refuses one altered on the way.
    const visit = async (token: string): Promise<number> =>
      (await send("/private", { headers: { authorization: `Bearer ${token}` } })).status
    expect(await visit(second.access_token)).toBe(200)
    const [header, , signature] = second.access_token.split(".")
    const forged = Buffer.from(JSON.stringify({ ...payload, roles: ["admin"] })).toString("base64url")
    expect(await visit(`${header}.${forged}.${signature}`)).toBe(401)
  })
})
