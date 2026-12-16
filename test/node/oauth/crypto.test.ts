import * as crypto from "node:crypto"

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { createJwtSigner, readClaims } from "../../../src/oauth/jwt.js"
import { createPkcePair, isPkceMethod, s256, verifiesChallenge } from "../../../src/oauth/pkce.js"
import * as secrets from "../../../src/oauth/secrets.js"

const { randomHex, randomToken } = secrets

// Wrapped so the tests can see that secret comparisons go through it (CWE-208).
vi.mock("../../../src/oauth/secrets.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../src/oauth/secrets.js")>()
  return { ...actual, sameSecret: vi.fn(actual.sameSecret) }
})
const sameSecret = vi.mocked(secrets.sameSecret)
beforeEach(() => {
  sameSecret.mockClear()
})
afterEach(() => vi.useRealTimers())

describe("sameSecret", () => {
  it("matches equal strings, including two empty ones", () => {
    expect(sameSecret("abc", "abc")).toBe(true)
    expect(sameSecret("", "")).toBe(true)
  })

  it("rejects a difference anywhere, the first byte included", () => {
    expect(sameSecret("abc", "abd")).toBe(false)
    expect(sameSecret("xbc", "abc")).toBe(false)
    expect(sameSecret("", "a")).toBe(false)
  })

  it("compares multi-byte characters by their bytes", () => {
    expect(sameSecret("café", "café")).toBe(true)
    expect(sameSecret("café", "cafe")).toBe(false)
  })

  it("tells apart secrets that differ only in their last byte", () => {
    expect(sameSecret("a".repeat(64), `${"a".repeat(63)}b`)).toBe(false)
    expect(sameSecret("short", "much longer")).toBe(false)
  })
})

describe("random values", () => {
  it("are fresh each time, in the expected alphabets", () => {
    expect(randomToken()).not.toBe(randomToken())
    expect(randomToken()).toMatch(/^[A-Za-z0-9_-]{43}$/)
    expect(randomHex(16)).toMatch(/^[0-9a-f]{32}$/)
  })
})

describe("PKCE (RFC 7636)", () => {
  // RFC 7636 Appendix B.
  const verifier = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk"
  const challenge = "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM"

  it("computes the S256 challenge of the RFC's example", async () => {
    expect(await s256(verifier)).toBe(challenge)
  })

  it("makes a 128-character verifier of unreserved characters, with its challenge", async () => {
    const pair = await createPkcePair()
    expect(pair.verifier).toMatch(/^[A-Za-z0-9_-]{128}$/)
    expect(pair.challenge).toBe(await s256(pair.verifier))
    expect((await createPkcePair()).verifier).not.toBe(pair.verifier)
  })

  it("accepts the right verifier for S256 and for plain", async () => {
    expect(await verifiesChallenge(verifier, challenge, "S256")).toBe(true)
    expect(await verifiesChallenge("plain-verifier", "plain-verifier", "plain")).toBe(true)
  })

  it("rejects a wrong verifier, of the same length or not, without throwing", async () => {
    expect(await verifiesChallenge(`${verifier.slice(0, -1)}x`, challenge, "S256")).toBe(false)
    expect(await verifiesChallenge("plain-verifiex", "plain-verifier", "plain")).toBe(false)
    expect(await verifiesChallenge("short", "plain-verifier", "plain")).toBe(false)
    expect(await verifiesChallenge(verifier, `${challenge}x`, "S256")).toBe(false)
  })

  it("rejects empty values and unknown methods", async () => {
    expect(await verifiesChallenge("", challenge, "S256")).toBe(false)
    expect(await verifiesChallenge(verifier, "", "S256")).toBe(false)
    expect(await verifiesChallenge(verifier, verifier, "S512")).toBe(false)
    expect(isPkceMethod("S256") && isPkceMethod("plain") && !isPkceMethod("s256")).toBe(true)
  })

  it("compares through sameSecret on both methods", async () => {
    await verifiesChallenge(verifier, challenge, "S256")
    await verifiesChallenge("abc", "abd", "plain")
    expect(sameSecret).toHaveBeenCalledTimes(2)
  })
})

describe("the JWT signer", () => {
  const ISSUER = "https://mcp.test"
  const signer = createJwtSigner(ISSUER, "signing-secret")
  const issue = (lifetime = 3600, extraClaims?: Record<string, unknown>) =>
    signer.issue({
      audience: ISSUER,
      clientId: "client-1",
      extraClaims,
      lifetime,
      scope: ["User.Read", "Mail.Read"],
      use: "access",
    })
  /** Why `token` fails to verify, or "ok". */
  const why = async (token: string): Promise<string> =>
    (await signer.verify(token)).fold(
      (reason) => reason,
      () => "ok",
    )
  const b64url = (text: string): string => Buffer.from(text).toString("base64url")
  const hmac = (input: string): string =>
    crypto.createHmac("sha256", "signing-secret").update(input).digest("base64url")

  it("issues an RFC 7519 JWT: three base64url parts, an HS256 header, and the server's claims", async () => {
    vi.useFakeTimers({ now: 1_700_000_000_000, toFake: ["Date"] })
    const { jti, token } = await issue(600)
    const parts = token.split(".")
    expect(parts).toHaveLength(3)
    parts.forEach((part) => expect(part).toMatch(/^[A-Za-z0-9_-]+$/))
    expect(JSON.parse(Buffer.from(parts[0] ?? "", "base64url").toString())).toEqual({ alg: "HS256", typ: "JWT" })
    expect(readClaims(token).orUndefined()).toEqual({
      aud: ISSUER,
      client_id: "client-1",
      exp: 1_700_000_600,
      iat: 1_700_000_000,
      iss: ISSUER,
      jti,
      scope: ["User.Read", "Mail.Read"],
      token_use: "access",
    })
  })

  it("gives every token its own id", async () => {
    expect((await issue()).jti).not.toBe((await issue()).jti)
  })

  it("verifies its own tokens and returns their claims", async () => {
    const { jti, token } = await issue()
    expect((await signer.verify(token)).orThrow()).toMatchObject({ client_id: "client-1", jti })
  })

  it("signs with HMAC-SHA256 over the secret's UTF-8 bytes, as FastMCP did", async () => {
    const [header, payload, signature] = (await issue()).token.split(".") as [string, string, string]
    expect(signature).toBe(hmac(`${header}.${payload}`))
  })

  it("verifies a token Node's HMAC signed, so tokens already issued keep working", async () => {
    const claims = { aud: ISSUER, client_id: "c", exp: Math.floor(Date.now() / 1000) + 60, iss: ISSUER, jti: "j" }
    const unsigned = `${b64url(JSON.stringify({ alg: "HS256", typ: "JWT" }))}.${b64url(JSON.stringify(claims))}`
    expect(await why(`${unsigned}.${hmac(unsigned)}`)).toBe("ok")
  })

  it("adds extra claims after its own, and verifies them", async () => {
    const { token } = await issue(3600, { name: "Ada", oid: "user-1" })
    expect(Object.keys(readClaims(token).orThrow())).toEqual([
      "aud",
      "client_id",
      "exp",
      "iat",
      "iss",
      "jti",
      "scope",
      "name",
      "oid",
      "token_use",
    ])
    expect(await why(token)).toBe("ok")
  })

  it("rejects a token signed with another secret", async () => {
    const other = await createJwtSigner(ISSUER, "another-secret").issue({
      audience: ISSUER,
      clientId: "c",
      lifetime: 60,
      scope: [],
      use: "access",
    })
    expect(await why(other.token)).toBe("bad signature")
  })

  it("rejects a tampered payload, and forged signatures of any length", async () => {
    const [header, payload, signature] = (await issue()).token.split(".") as [string, string, string]
    const tampered = b64url(
      JSON.stringify({ ...(readClaims(`${header}.${payload}.${signature}`).orThrow() as object), client_id: "evil" }),
    )
    expect(await why(`${header}.${tampered}.${signature}`)).toBe("bad signature")
    const flipped = `${signature.slice(0, -1)}${signature.endsWith("A") ? "B" : "A"}`
    expect(await why(`${header}.${payload}.${flipped}`)).toBe("bad signature")
    expect(await why(`${header}.${payload}.${signature}extra`)).toBe("bad signature")
  })

  it("compares signatures through sameSecret", async () => {
    const [header, payload, signature] = (await issue()).token.split(".") as [string, string, string]
    sameSecret.mockClear()
    await signer.verify(`${header}.${payload}.${signature}`)
    await signer.verify(`${header}.${payload}.short`)
    expect(sameSecret).toHaveBeenCalledTimes(2)
  })

  it("rejects an expired token", async () => {
    vi.useFakeTimers({ now: 1_700_000_000_000, toFake: ["Date"] })
    const { token } = await issue(60)
    vi.setSystemTime(1_700_000_060_000)
    expect(await why(token)).toBe("expired")
  })

  it("rejects a token from another issuer or for another audience", async () => {
    const elsewhere = await createJwtSigner("https://other.test", "signing-secret").issue({
      audience: "https://other.test",
      clientId: "c",
      lifetime: 60,
      scope: [],
      use: "access",
    })
    expect(await why(elsewhere.token)).toBe("wrong issuer")
    const forAnother = await signer.issue({
      audience: "https://other.test/mcp",
      clientId: "c",
      lifetime: 60,
      scope: [],
      use: "access",
    })
    expect(await why(forAnother.token)).toBe("wrong audience")
  })

  it("rejects a header that names another algorithm, even with a valid signature", async () => {
    const [, payload] = (await issue()).token.split(".") as [string, string]
    const none = b64url(JSON.stringify({ alg: "none", typ: "JWT" }))
    expect(await why(`${none}.${payload}.${hmac(`${none}.${payload}`)}`)).toBe("unsupported algorithm")
  })

  it("rejects malformed tokens without throwing", async () => {
    for (const token of ["", "a.b", "a.b.c.d", "not a token", `${b64url("[]")}.x.y`])
      expect(await why(token)).not.toBe("ok")
  })

  it("rejects a validly signed payload that is not an object", async () => {
    const header = b64url(JSON.stringify({ alg: "HS256", typ: "JWT" }))
    const payload = b64url("42")
    expect(await why(`${header}.${payload}.${hmac(`${header}.${payload}`)}`)).toBe("unreadable claims")
  })

  it("reads claims from a payload that isn't valid base64url as none, without throwing", () => {
    expect(readClaims("a.!!!.c").isNone()).toBe(true)
  })
})
