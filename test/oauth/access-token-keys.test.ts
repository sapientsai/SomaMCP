// Access tokens an outside resource server can check: signed with `accessTokenKeys`, published as a JWKS,
// and saying about the user what `accessTokenClaims` returns. `jose` stands in for the resource server.
import { createHmac } from "node:crypto"

import { Option } from "functype"
import { createLocalJWKSet, decodeProtectedHeader, jwtVerify } from "jose"
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest"

import { createServer } from "../../src/node/index.js"
import type { AccessTokenUser } from "../../src/oauth/accessClaims.js"
import { createOAuthProxyProvider as createPortableProvider } from "../../src/oauth/index.js"
import { createJwtSigner, readClaims } from "../../src/oauth/jwt.js"
import { type AccessTokenKey, type AccessTokenKeys, createKeySet, publicJwks } from "../../src/oauth/keys.js"
import { createMemoryStore } from "../../src/oauth/stores/memory.js"
import {
  BASE,
  CALLBACK,
  createFakeProvider,
  createTestServer,
  issueTokens,
  json,
  pkcePair,
  providerCallback,
  redirectOf,
  register,
  right,
  signIn,
  type TestServer,
  wire,
} from "../node/oauth/harness.js"

const makeKey = async (alg: "ES256" | "RS256", kid: string): Promise<AccessTokenKey> => {
  const params =
    alg === "ES256"
      ? { name: "ECDSA", namedCurve: "P-256" }
      : { hash: "SHA-256", modulusLength: 2048, name: "RSASSA-PKCS1-v1_5", publicExponent: new Uint8Array([1, 0, 1]) }
  const pair = (await crypto.subtle.generateKey(params, true, ["sign", "verify"])) as CryptoKeyPair
  return { ...(await crypto.subtle.exportKey("jwk", pair.privateKey)), alg, kid }
}

let ec: AccessTokenKey
let ecNext: AccessTokenKey
let rsa: AccessTokenKey
beforeAll(async () => {
  ;[ec, ecNext, rsa] = await Promise.all([
    makeKey("ES256", "ec-1"),
    makeKey("ES256", "ec-2"),
    makeKey("RS256", "rsa-1"),
  ])
})

const servers: TestServer[] = []
afterEach(() => {
  servers.splice(0).forEach((s) => s.close())
  vi.useRealTimers()
})

const b64 = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString("base64url")
const idToken = (claims: object): string => `${b64({ alg: "none" })}.${b64(claims)}.x`

/** The provider's answer: an id token for `claims`, unless it is null. */
const answer = (claims: object | null, n = 1, extra: object = {}): Response =>
  json({
    access_token: `a${n}`,
    expires_in: 7200,
    ...(claims === null ? {} : { id_token: idToken(claims) }),
    refresh_token: `r${n}`,
    scope: "User.Read Mail.Read",
    ...extra,
  })

const ADA = { name: "Ada", oid: "object-1", sub: "sub-1" }

type Overrides = NonNullable<Parameters<typeof createTestServer>[1]>

const setup = (overrides: Overrides = {}) => {
  const provider = createFakeProvider()
  const error = vi.fn()
  const server = createTestServer(provider, {
    accessTokenKeys: { signing: ec },
    logger: { error, warn: () => {} },
    ...overrides,
  })
  servers.push(server)
  return { error, provider, server }
}

const signedIn = async (overrides: Overrides = {}, claims: object | null = ADA) => {
  const env = setup(overrides)
  const { client_id: clientId } = await register(env.server)
  env.provider.queue(answer(claims))
  return { ...env, clientId, tokens: await issueTokens(env.server, clientId) }
}

const refresh = (server: TestServer, clientId: string, refreshToken: string | undefined) =>
  server.token({ clientId, grantType: "refresh_token", refreshToken })

/** Checks a token as a gateway would: with the published keys, the issuer and the audience, and nothing else. */
const verifiedBy = async (keys: AccessTokenKeys, token: string, audience = BASE) =>
  jwtVerify(token, createLocalJWKSet(publicJwks(keys) as never), { audience, issuer: BASE })

describe("access tokens signed with accessTokenKeys", () => {
  it.each(["ES256", "RS256"] as const)("verify against the published keys, %s", async (alg) => {
    const signing = alg === "ES256" ? ec : rsa
    const { clientId, tokens } = await signedIn({ accessTokenKeys: { signing } })
    const { payload, protectedHeader } = await verifiedBy({ signing }, tokens.access_token)
    expect(protectedHeader).toEqual({ alg, kid: signing.kid, typ: "at+jwt" })
    expect(payload).toEqual({
      aud: BASE,
      client_id: clientId,
      exp: expect.any(Number),
      iat: expect.any(Number),
      iss: BASE,
      jti: expect.any(String),
      scope: "User.Read Mail.Read",
      sub: "sub-1",
      token_use: "access",
    })
  })

  it("leave the refresh token on HS256, so it is no bearer token elsewhere", async () => {
    const { tokens } = await signedIn()
    const refreshToken = tokens.refresh_token ?? ""
    expect(decodeProtectedHeader(refreshToken)).toEqual({ alg: "HS256", typ: "JWT" })
    await expect(verifiedBy({ signing: ec }, refreshToken)).rejects.toThrow()
  })

  it("open this server too, and stop when the user is revoked", async () => {
    const { server, tokens } = await signedIn()
    expect((await server.resolve(tokens.access_token)).orUndefined()?.accessToken).toBe("a1")
    await server.revokeUser("sub-1")
    expect((await server.resolve(tokens.access_token)).isNone()).toBe(true)
  })

  it("name the resource they were asked for in aud, and open no other", async () => {
    const [a, b] = ["https://a.test/mcp", "https://b.test/mcp"]
    const env = setup({ consentRequired: false, resources: [a, b] })
    const { client_id: clientId } = await register(env.server)
    const pkce = pkcePair()
    const params = { client_id: clientId, code_challenge: pkce.challenge, code_challenge_method: "S256" }
    const toProvider = redirectOf(
      right(await env.server.authorize({ ...params, redirect_uri: CALLBACK, response_type: "code" }, [a])),
    )
    env.provider.queue(answer(ADA))
    const back = redirectOf(right(await env.server.callback(providerCallback(toProvider))))
    const tokens = right(
      await env.server.token({
        clientId,
        code: back.searchParams.get("code") ?? "",
        codeVerifier: pkce.verifier,
        grantType: "authorization_code",
      }),
    )
    await expect(verifiedBy({ signing: ec }, tokens.access_token, a)).resolves.toBeDefined()
    await expect(verifiedBy({ signing: ec }, tokens.access_token, b)).rejects.toThrow()
    expect((await env.server.resolve(tokens.access_token, Option(a))).isSome()).toBe(true)
    expect((await env.server.resolve(tokens.access_token, Option(b))).isNone()).toBe(true)
  })

  it("leave scope out when the provider granted none", async () => {
    const { token } = await createJwtSigner(BASE, "s", undefined, Option(createKeySet({ signing: ec }))).issue({
      audience: BASE,
      clientId: "c",
      extraClaims: { sub: "u" },
      lifetime: 60,
      scope: [],
      use: "access",
    })
    expect(readClaims(token).orThrow()).not.toHaveProperty("scope")
  })

  it("last an hour at most by default, and what accessTokenMax says otherwise", async () => {
    const lifetimeOf = (token: string): number => {
      const { exp, iat } = readClaims(token).orThrow() as { exp: number; iat: number }
      return exp - iat
    }
    const standard = await signedIn()
    expect([standard.tokens.expires_in, lifetimeOf(standard.tokens.access_token)]).toEqual([3600, 3600])
    const short = await signedIn({ lifetimes: { accessTokenMax: 300 } })
    expect([short.tokens.expires_in, lifetimeOf(short.tokens.access_token)]).toEqual([300, 300])
    const hs256 = await signedIn({ accessTokenKeys: undefined })
    expect(hs256.tokens.expires_in).toBe(7200)
    const capped = await signedIn({ accessTokenKeys: undefined, lifetimes: { accessTokenMax: 300 } })
    expect(capped.tokens.expires_in).toBe(300)
  })

  it("use subjectClaim for sub, also when the claims setting copies another", async () => {
    const { tokens } = await signedIn({ claims: true, subjectClaim: "oid" })
    expect(readClaims(tokens.access_token).orThrow()).toMatchObject({ name: "Ada", oid: "object-1", sub: "object-1" })
  })
})

describe("what the server accepts once accessTokenKeys is set", () => {
  it("keeps tokens it signed with HS256 working, and refreshes them into new ones", async () => {
    const store = createMemoryStore()
    const before = await signedIn({ accessTokenKeys: undefined, store })
    const { provider, server } = setup({ store })
    expect((await server.resolve(before.tokens.access_token)).isSome()).toBe(true)
    provider.queue(answer(ADA, 2))
    const next = right(await refresh(server, before.clientId, before.tokens.refresh_token))
    expect(decodeProtectedHeader(next.access_token).alg).toBe("ES256")
    expect((await server.resolve(next.access_token)).isSome()).toBe(true)
  })

  it("accepts the old key's tokens during a rollover, and not once it is gone", async () => {
    const store = createMemoryStore()
    const { tokens } = await signedIn({ store })
    const rolling = setup({ accessTokenKeys: { published: [ec], signing: ecNext }, store })
    expect((await rolling.server.resolve(tokens.access_token)).isSome()).toBe(true)
    await expect(verifiedBy({ published: [ec], signing: ecNext }, tokens.access_token)).resolves.toBeDefined()
    const done = setup({ accessTokenKeys: { signing: ecNext }, store })
    expect((await done.server.resolve(tokens.access_token)).isNone()).toBe(true)
    await expect(verifiedBy({ signing: ecNext }, tokens.access_token)).rejects.toThrow()
  })

  it("publishes the next key without signing with it", async () => {
    const { server, tokens } = await signedIn({ accessTokenKeys: { published: [ecNext], signing: ec } })
    expect(server.jwks.orThrow().keys.map((key) => key.kid)).toEqual(["ec-1", "ec-2"])
    expect(decodeProtectedHeader(tokens.access_token).kid).toBe("ec-1")
  })

  it("refuses an access token sent as a refresh token", async () => {
    const { clientId, server, tokens } = await signedIn()
    expect(wire(await refresh(server, clientId, tokens.access_token)).code).toBe("invalid_grant")
  })
})

describe("the checks on a token with a kid", () => {
  const keys = () => createKeySet({ signing: ec })
  const signer = () => createJwtSigner(BASE, "signing-secret", undefined, Option(keys()))
  const header = { alg: "ES256", kid: "ec-1", typ: "at+jwt" }
  const claims = () => ({
    aud: BASE,
    client_id: "c",
    exp: Math.floor(Date.now() / 1000) + 60,
    iat: 0,
    iss: BASE,
    jti: "j",
    sub: "u",
    token_use: "access",
  })
  const forge = async (head: object, body: object, sign: (input: string) => Promise<string>): Promise<string> => {
    const input = `${b64(head)}.${b64(body)}`
    return `${input}.${await sign(input)}`
  }
  const why = async (token: string): Promise<string> =>
    (await signer().verify(token)).fold(
      (reason) => reason,
      () => "ok",
    )
  const hmac = (secret: string) => (input: string) =>
    Promise.resolve(createHmac("sha256", secret).update(input).digest("base64url"))

  it("accepts one signed by that key", async () => {
    expect(await why(await forge(header, claims(), keys().sign))).toBe("ok")
  })

  it.each<[string, object, object, string]>([
    ["without token_use", {}, { token_use: undefined }, "not an access token"],
    ["that says it is a refresh token", {}, { token_use: "refresh" }, "not an access token"],
    ["of another type", { typ: "JWT" }, {}, "wrong type"],
    ["from another issuer", {}, { iss: "https://other.test" }, "wrong issuer"],
    ["for another audience", {}, { aud: "https://other.test" }, "wrong audience"],
    ["that has expired", {}, { exp: 1 }, "expired"],
    ["with an unknown kid", { kid: "nope" }, {}, "bad signature"],
    ["with a kid that isn't a string", { kid: 1 }, {}, "bad signature"],
    ["that names another algorithm", { alg: "RS256" }, {}, "bad signature"],
    ["that names none", { alg: "none" }, {}, "bad signature"],
  ])("refuses a token %s", async (_name, head, body, reason) => {
    expect(await why(await forge({ ...header, ...head }, { ...claims(), ...body }, keys().sign))).toBe(reason)
  })

  it("refuses HS256 under its kid, signed with the public key or with the server's secret", async () => {
    const [jwk] = publicJwks({ signing: ec }).keys
    const secrets = ["signing-secret", JSON.stringify(jwk), String(jwk?.x), `${jwk?.x}${jwk?.y}`]
    for (const secret of secrets)
      expect(await why(await forge({ ...header, alg: "HS256" }, claims(), hmac(secret)))).toBe("bad signature")
  })

  it("refuses one signed by the key but without a kid, and malformed signatures", async () => {
    expect(await why(await forge({ alg: "ES256", typ: "at+jwt" }, claims(), keys().sign))).toBe("bad signature")
    const good = await forge(header, claims(), keys().sign)
    for (const signature of ["", "!!!", "AAAA", `${good.split(".")[2]}AAAA`])
      expect(await why(`${good.split(".").slice(0, 2).join(".")}.${signature}`)).toBe("bad signature")
  })

  it("refuses any token with a kid when there are no keys", async () => {
    const plain = createJwtSigner(BASE, "signing-secret")
    const token = await forge({ alg: "HS256", kid: "x", typ: "JWT" }, claims(), hmac("signing-secret"))
    expect((await plain.verify(token)).isLeft()).toBe(true)
  })
})

describe("accessTokenClaims", () => {
  it("puts exactly its claims in the access token, arrays included, and none in the refresh token", async () => {
    const hook = vi.fn((_user: AccessTokenUser) => ({
      claims: { department: undefined, roles: ["admin", "editor"], sub: "dir-1", username: "ada" },
    }))
    const { clientId, tokens } = await signedIn({ accessTokenClaims: hook, claims: true })
    const { aud, client_id, exp, iat, iss, jti, scope, token_use, ...own } = readClaims(tokens.access_token).orThrow()
    expect([aud, client_id, iss, scope, token_use]).toEqual([BASE, clientId, BASE, "User.Read Mail.Read", "access"])
    expect([exp, iat, jti].every((value) => value !== undefined)).toBe(true)
    expect(own).toEqual({ roles: ["admin", "editor"], sub: "dir-1", username: "ada" })
    expect(readClaims(tokens.refresh_token ?? "").orThrow()).not.toHaveProperty("roles")
    expect(hook).toHaveBeenCalledWith(
      {
        claims: ADA,
        clientId,
        resource: BASE,
        tokens: expect.objectContaining({ accessToken: "a1" }),
        via: "sign-in",
      },
      // No signal: nothing limits how long a sign-in waits, and one that never aborts would look as if it did.
      {},
    )
  })

  it("works with HS256 tokens too, which need no sub", async () => {
    const { tokens } = await signedIn({
      accessTokenClaims: () => ({ claims: { roles: ["admin"] } }),
      accessTokenKeys: undefined,
    })
    const claims = readClaims(tokens.access_token).orThrow()
    expect(claims).toMatchObject({ roles: ["admin"], scope: ["User.Read", "Mail.Read"] })
    expect(claims).not.toHaveProperty("sub")
  })

  it("falls back to subjectClaim for a sub it doesn't give", async () => {
    const { tokens } = await signedIn({ accessTokenClaims: () => ({ claims: {} }), subjectClaim: "oid" })
    expect(readClaims(tokens.access_token).orThrow().sub).toBe("object-1")
  })

  it("runs again on a refresh, so a changed role takes effect, and not for a refresh answered again", async () => {
    const role = { now: "admin" }
    const hook = vi.fn(async () => ({ claims: { role: role.now } }))
    const { clientId, provider, server, tokens } = await signedIn({ accessTokenClaims: hook })
    role.now = "viewer"
    provider.queue(answer(ADA, 2))
    const next = right(await refresh(server, clientId, tokens.refresh_token))
    expect(readClaims(next.access_token).orThrow().role).toBe("viewer")
    expect(right(await refresh(server, clientId, tokens.refresh_token))).toEqual(next)
    expect(hook).toHaveBeenCalledTimes(2)
  })

  const BAD_ANSWERS: ReadonlyArray<[string, () => unknown]> = [
    [
      "throws",
      () => {
        throw new Error("down")
      },
    ],
    ["rejects", () => Promise.reject(new Error("down"))],
    ["returns a reserved name", () => ({ claims: { aud: "https://other.test", sub: "u" } })],
    ["returns token_use", () => ({ claims: { token_use: "refresh" } })],
    ["returns a sub that isn't a string", () => ({ claims: { sub: 7 } })],
    ["returns an empty sub", () => ({ claims: { sub: "" } })],
    ["returns nothing", () => undefined],
    ["returns claims that aren't an object", () => ({ claims: ["admin"] })],
    ["returns a refusal that isn't a string", () => ({ claims: {}, refuse: true })],
    ["returns a value JSON can't hold", () => ({ claims: { big: 1n } })],
    ["returns claims that write themselves as null", () => ({ claims: { toJSON: () => null } })],
    ["returns claims that write themselves as a list", () => ({ claims: { toJSON: () => ["admin"] } })],
    ["returns claims that write a reserved name", () => ({ claims: { toJSON: () => ({ aud: "x" }) } })],
    [
      "returns an answer that throws when read",
      () => ({
        get claims() {
          throw new Error("down")
        },
      }),
    ],
  ]

  it.each(BAD_ANSWERS)("issues nothing when it %s, and the same code works once it's fixed", async (_name, bad) => {
    const broken = { now: true }
    const { error, provider, server } = setup({
      accessTokenClaims: (() => (broken.now ? bad() : { claims: {} })) as never,
    })
    const { client_id: clientId } = await register(server)
    provider.queue(answer(ADA))
    const { code, verifier } = await signIn(server, clientId)
    const redeem = () => server.token({ clientId, code, codeVerifier: verifier, grantType: "authorization_code" })
    expect(wire(await redeem())).toMatchObject({ code: "server_error", status: 503 })
    expect(error).toHaveBeenCalledWith(expect.stringContaining("accessTokenClaims failed"), expect.anything())
    broken.now = false
    expect((await redeem()).isRight()).toBe(true)
  })

  it.each(BAD_ANSWERS)(
    "keeps the session when it %s on a refresh, with the provider's newest token",
    async (_n, bad) => {
      const broken = { now: false }
      const { clientId, provider, server, tokens } = await signedIn({
        accessTokenClaims: (() => (broken.now ? bad() : { claims: {} })) as never,
      })
      broken.now = true
      provider.queue(answer(ADA, 2))
      expect(wire(await refresh(server, clientId, tokens.refresh_token))).toMatchObject({ code: "server_error" })
      expect((await server.resolve(tokens.access_token)).orUndefined()?.accessToken).toBe("a1")
      broken.now = false
      provider.queue(answer(ADA, 3))
      expect((await refresh(server, clientId, tokens.refresh_token)).isRight()).toBe(true)
      expect(provider.requests.map(({ body }) => body.get("refresh_token")).filter(Boolean)).toEqual(["r1", "r2"])
    },
  )

  it("refuses at redemption with its reason, and the code is spent", async () => {
    const refuse = { now: true }
    const { provider, server } = setup({
      accessTokenClaims: () => (refuse.now ? { refuse: "No seat." } : { claims: {} }),
    })
    const { client_id: clientId } = await register(server)
    provider.queue(answer(ADA))
    const { code, verifier } = await signIn(server, clientId)
    const redeem = () => server.token({ clientId, code, codeVerifier: verifier, grantType: "authorization_code" })
    expect(wire(await redeem())).toEqual({ code: "invalid_grant", description: "No seat.", status: 400 })
    refuse.now = false
    expect(wire(await redeem())).toMatchObject({ description: "The authorization code was already used." })
  })

  it("isn't asked about a code whose checks fail", async () => {
    const hook = vi.fn(() => ({ claims: {} }))
    const { provider, server } = setup({ accessTokenClaims: hook })
    const { client_id: clientId } = await register(server)
    provider.queue(answer(ADA))
    const { code } = await signIn(server, clientId)
    await server.token({ clientId, code, codeVerifier: "wrong", grantType: "authorization_code" })
    expect(hook).not.toHaveBeenCalled()
  })

  it("isn't asked on a refresh that acceptSignIn refuses", async () => {
    const refuse = { now: false }
    const hook = vi.fn(() => ({ claims: {} }))
    const { clientId, provider, server, tokens } = await signedIn({
      acceptSignIn: () => (refuse.now ? "Not on the list." : undefined),
      accessTokenClaims: hook,
    })
    refuse.now = true
    provider.queue(answer(ADA, 2))
    expect(wire(await refresh(server, clientId, tokens.refresh_token)).description).toBe("Not on the list.")
    expect(hook).toHaveBeenCalledTimes(1)
  })

  it("answers two redemptions of one code at once with one pair of tokens", async () => {
    const { provider, server } = setup({
      accessTokenClaims: () => new Promise((done) => setTimeout(() => done({ claims: {} }), 5)),
    })
    const { client_id: clientId } = await register(server)
    provider.queue(answer(ADA))
    const { code, verifier } = await signIn(server, clientId)
    const redeem = () => server.token({ clientId, code, codeVerifier: verifier, grantType: "authorization_code" })
    const both = await Promise.all([redeem(), redeem()])
    expect(both.map((result) => result.isRight()).sort()).toEqual([false, true])
  })

  it("ends the session when it refuses on a refresh", async () => {
    const refuse = { now: false }
    const { clientId, provider, server, tokens } = await signedIn({
      accessTokenClaims: () => (refuse.now ? { refuse: "Account disabled." } : { claims: {} }),
    })
    refuse.now = true
    provider.queue(answer(ADA, 2))
    expect(wire(await refresh(server, clientId, tokens.refresh_token))).toMatchObject({
      code: "invalid_grant",
      description: "Account disabled.",
    })
    refuse.now = false
    expect(wire(await refresh(server, clientId, tokens.refresh_token)).description).toContain("already used")
  })

  it("leaves no gap for a revocation made while acceptSignIn was answering, with or without keys", async () => {
    for (const accessTokenKeys of [{ signing: ec }, undefined]) {
      const during: { revoke?: () => Promise<void> } = {}
      const { clientId, provider, server, tokens } = await signedIn({
        acceptSignIn: async () => {
          await during.revoke?.()
          return undefined
        },
        accessTokenKeys,
      })
      during.revoke = () => server.revokeUser("sub-1")
      provider.queue(() => new Promise((done) => setTimeout(() => done(answer(ADA, 2)), 5)))
      expect(wire(await refresh(server, clientId, tokens.refresh_token)).description).toContain("revoked")
    }
  })

  it("can't outrun a revocation made while it was answering", async () => {
    const during: { revoke?: () => Promise<void> } = {}
    const { clientId, provider, server, tokens } = await signedIn({
      accessTokenClaims: async () => {
        await during.revoke?.()
        return { claims: {} }
      },
    })
    during.revoke = () => server.revokeUser("sub-1")
    provider.queue(() => new Promise((done) => setTimeout(() => done(answer(ADA, 2)), 5)))
    expect(wire(await refresh(server, clientId, tokens.refresh_token)).description).toContain("revoked")
  })
})

describe("a sign-in with no id token", () => {
  it("can't be configured with keys and nothing to name the user", () => {
    expect(() => setup({ scopes: ["User.Read"] })).toThrow(
      /accessTokenKeys needs openid in scopes, or accessTokenClaims/,
    )
    expect(() => setup({ accessTokenClaims: () => ({ claims: { sub: "u" } }), scopes: ["User.Read"] })).not.toThrow()
    expect(() => setup({ accessTokenKeys: undefined, scopes: ["User.Read"] })).not.toThrow()
  })

  it("issues nothing at redemption, and leaves the code usable", async () => {
    const sub = { now: {} as { sub?: string } }
    const { error, provider, server } = setup({ accessTokenClaims: () => ({ claims: sub.now }) })
    const { client_id: clientId } = await register(server)
    provider.queue(answer(null))
    const { code, verifier } = await signIn(server, clientId)
    const redeem = () => server.token({ clientId, code, codeVerifier: verifier, grantType: "authorization_code" })
    expect(wire(await redeem()).code).toBe("server_error")
    expect(error).toHaveBeenCalledWith(expect.stringContaining("needs a sub"))
    sub.now = { sub: "u" }
    expect((await redeem()).isRight()).toBe(true)
  })

  it("ends a session from before openid was asked for, on its refresh", async () => {
    const store = createMemoryStore()
    const old = await signedIn({ accessTokenKeys: undefined, scopes: ["User.Read"], store }, null)
    const { provider, server } = setup({ store })
    provider.queue(answer(null, 2))
    expect(wire(await refresh(server, old.clientId, old.tokens.refresh_token))).toMatchObject({
      code: "invalid_grant",
      description: "This sign-in doesn't say who signed in. Sign in again.",
    })
  })
})

describe("publicJwks, and the keys it refuses", () => {
  it("has only the public members of each key", () => {
    const jwks = publicJwks({
      published: [rsa],
      signing: { ...ec, ext: true, key_ops: ["sign"], oth: [], secret: "s" },
    })
    expect(jwks.keys.map((key) => Object.keys(key).sort())).toEqual([
      ["alg", "crv", "kid", "kty", "use", "x", "y"],
      ["alg", "e", "kid", "kty", "n", "use"],
    ])
    for (const member of ["d", "p", "q", "dp", "dq", "qi"])
      for (const key of [ec, rsa])
        if (key[member] !== undefined) expect(JSON.stringify(jwks)).not.toContain(String(key[member]))
  })

  it("takes a published key as a public JWK", async () => {
    const [publicOnly] = publicJwks({ signing: ec }).keys
    const keys: AccessTokenKeys = { published: [publicOnly as AccessTokenKey], signing: ecNext }
    expect(publicJwks(keys).keys.map((key) => key.kid)).toEqual(["ec-2", "ec-1"])
    const token = await createKeySet({ signing: ec }).sign("input")
    expect(await createKeySet(keys).verify("ec-1", "ES256", "input", token)).toBe(true)
  })

  it.each<[string, () => unknown, RegExp]>([
    ["no signing key", () => ({}), /a key is not a JWK/],
    ["a key without a kid", () => ({ signing: { ...ec, kid: undefined } }), /a key has no kid/],
    ["an empty kid", () => ({ signing: { ...ec, kid: "" } }), /a key has no kid/],
    ["no alg", () => ({ signing: { ...ec, alg: undefined } }), /"ec-1" needs an alg/],
    ["a symmetric key", () => ({ signing: { alg: "HS256", k: "c2VjcmV0", kid: "s", kty: "oct" } }), /"s" needs an alg/],
    [
      "a symmetric key that claims ES256",
      () => ({ signing: { alg: "ES256", k: "c2VjcmV0", kid: "s", kty: "oct" } }),
      /needs kty EC/,
    ],
    ["an alg for another key type", () => ({ signing: { ...ec, alg: "RS256" } }), /needs kty RSA/],
    ["another curve", () => ({ signing: { ...ec, crv: "P-384" } }), /P-256/],
    ["a key for encryption", () => ({ signing: { ...ec, use: "enc" } }), /use other than "sig"/],
    ["a public key to sign with", () => ({ signing: { ...ec, d: undefined } }), /whole private key/],
    ["part of an RSA private key", () => ({ signing: { ...rsa, qi: undefined } }), /whole private key/],
    ["a short RSA key", () => ({ signing: { ...rsa, n: String(rsa.n).slice(0, 172) } }), /2048 bits/],
    ["two keys with one kid", () => ({ published: [{ ...ecNext, kid: "ec-1" }], signing: ec }), /share a kid/],
    ["a bad published key", () => ({ published: [{ ...rsa, n: "!" }], signing: ec }), /"rsa-1" is not an RSA key/],
  ])("throws on %s, when the server is created and here, without showing the key", (_name, keys, reason) => {
    const bad = keys() as AccessTokenKeys
    expect(() => publicJwks(bad)).toThrow(reason)
    expect(() => setup({ accessTokenKeys: bad })).toThrow(reason)
    const message = (() => {
      try {
        publicJwks(bad)
        return ""
      } catch (error) {
        return String(error)
      }
    })()
    for (const secret of [ec.d, rsa.d, "c2VjcmV0"]) expect(message).not.toContain(String(secret))
  })
})

describe("a private key whose parts don't belong together", () => {
  it.each<[string, () => AccessTokenKey]>([
    ["another key's private part", () => ({ ...ec, d: ecNext.d })],
    ["a point off the curve", () => ({ ...ec, y: ecNext.y })],
    ["another RSA key's modulus", () => ({ ...rsa, n: String(rsa.n).replace(/^./, (c) => (c === "v" ? "w" : "v")) })],
  ])("issues nothing for %s, and spends neither code nor refresh token", async (_name, broken) => {
    const store = createMemoryStore()
    const good = await signedIn({ store })
    good.provider.queue(answer(ADA))
    const { code, verifier } = await signIn(good.server, good.clientId)

    const { error, provider, server } = setup({ accessTokenKeys: { signing: broken() }, store })
    const redeemAt = (at: TestServer) =>
      at.token({ clientId: good.clientId, code, codeVerifier: verifier, grantType: "authorization_code" })
    expect(wire(await redeemAt(server))).toMatchObject({ code: "server_error", status: 503 })
    expect(wire(await refresh(server, good.clientId, good.tokens.refresh_token)).code).toBe("server_error")
    expect(provider.requests).toHaveLength(0)
    const logged = JSON.stringify(error.mock.calls)
    expect(logged).toContain("the signing key in accessTokenKeys doesn't work")
    for (const secret of [ec.d, ecNext.d, rsa.d]) expect(logged).not.toContain(String(secret))

    expect((await redeemAt(good.server)).isRight()).toBe(true)
    good.provider.queue(answer(ADA, 3))
    expect((await refresh(good.server, good.clientId, good.tokens.refresh_token)).isRight()).toBe(true)
  })
})

describe("the JWKS over HTTP", () => {
  const serve = (accessTokenKeys?: AccessTokenKeys) => {
    const auth = createPortableProvider({
      accessTokenKeys,
      baseUrl: BASE,
      encryptionKey: false,
      jwtSigningKey: "a-signing-key-of-at-least-32-characters",
      logger: { error: () => {}, warn: () => {} },
      scopes: ["openid"],
      store: createMemoryStore(),
      upstream: {
        authorizationEndpoint: "https://login.example/authorize",
        clientId: "c",
        clientSecret: "s",
        name: "Example",
        tokenEndpoint: "https://login.example/token",
      },
    })
    const server = createServer({ auth, enableDashboard: false, name: "s", version: "1.0.0" })
    return (path: string) => server.fetch(new Request(`${BASE}${path}`))
  }

  it("serves what publicJwks gives, where the metadata says", async () => {
    const keys = { published: [rsa], signing: ec }
    const get = serve(keys)
    const metadata = (await (await get("/.well-known/oauth-authorization-server")).json()) as { jwks_uri: string }
    expect(metadata.jwks_uri).toBe(`${BASE}/.well-known/jwks.json`)
    const response = await get(new URL(metadata.jwks_uri).pathname)
    expect(response.status).toBe(200)
    expect(response.headers.get("content-type")).toContain("application/json")
    expect(response.headers.get("cache-control")).toBe("public, max-age=300")
    expect(await response.json()).toEqual(publicJwks(keys))
  })

  it("has neither with HS256", async () => {
    const get = serve()
    expect(await (await get("/.well-known/oauth-authorization-server")).json()).not.toHaveProperty("jwks_uri")
    expect((await get("/.well-known/jwks.json")).status).toBe(404)
  })
})
