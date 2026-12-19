// private_key_jwt: which signed assertions prove who a client is, how its keys are fetched, and that each
// assertion works once.
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { exportJWK, generateKeyPair, type JWTPayload, SignJWT } from "jose"
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest"

import { createDiskStore, createEncryptedStore } from "../../src/node/index.js"
import { createClientAuthentication } from "../../src/oauth/clientAuthentication.js"
import { toWireError } from "../../src/oauth/errors.js"
import { type ClientDocument, createRecords } from "../../src/oauth/records.js"
import { createRemoteCache } from "../../src/oauth/remoteCache.js"
import { createKeyedStore } from "../../src/oauth/stores/keyed.js"
import { createMemoryStore } from "../../src/oauth/stores/memory.js"
import type { TokenStore } from "../../src/oauth/stores/types.js"

const ISSUER = "https://mcp.test"
const ID = "https://claude.ai/oauth/mcp-oauth-client-metadata/confidential_client"
const KEYS = "https://claude.ai/v1/mcp/jwks"
const TYPE = "urn:ietf:params:oauth:client-assertion-type:jwt-bearer"

type Signer = { alg: string; key: CryptoKey; kid: string; publicJwk: Record<string, unknown> }
const makeSigner = async (kid: string, alg = "ES256"): Promise<Signer> => {
  const { privateKey, publicKey } = await generateKeyPair(alg, { extractable: true })
  return { alg, key: privateKey, kid, publicJwk: { ...(await exportJWK(publicKey)), alg, kid, use: "sig" } }
}

const signers = {} as Record<"claude" | "next" | "rsa" | "stranger", Signer>
beforeAll(async () => {
  signers.claude = await makeSigner("k1")
  signers.next = await makeSigner("k2")
  signers.rsa = await makeSigner("r1", "RS256")
  signers.stranger = await makeSigner("k1")
})

const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => {
  vi.useRealTimers()
  for (const clean of cleanups.splice(0)) await clean()
})

const CLAUDE: ClientDocument = {
  authMethods: ["private_key_jwt"],
  clientId: ID,
  grantTypes: ["authorization_code"],
  jwksUri: KEYS,
  redirectUris: ["https://claude.ai/api/mcp/auth_callback"],
}

const seconds = () => Math.floor(Date.now() / 1000)

/** The claims and header Claude sends, as recorded on 2026-12-19. */
const claimsNow = (): JWTPayload => ({
  aud: ISSUER,
  exp: seconds() + 150,
  iat: seconds(),
  iss: ID,
  jti: crypto.randomUUID(),
  nbf: seconds() - 15,
  sub: ID,
})
const sign = (
  claims: Record<string, unknown> = {},
  header: Record<string, unknown> = {},
  signer: Signer = signers.claude,
): Promise<string> =>
  new SignJWT({ ...claimsNow(), ...claims })
    .setProtectedHeader({ alg: signer.alg, kid: signer.kid, typ: "client-authentication+jwt", ...header })
    .sign(signer.key)

const setup = ({ store = createMemoryStore(), trusted = true }: { store?: TokenStore; trusted?: boolean } = {}) => {
  const answer = {
    now: (): Promise<Response> | Response =>
      Response.json(
        { keys: [signers.claude.publicJwk, signers.rsa.publicJwk] },
        { headers: { "cache-control": "max-age=3600" } },
      ),
  }
  const fetched: string[] = []
  const logger = { error: vi.fn(), warn: vi.fn() }
  const records = createRecords(store)
  const cache = createRemoteCache(
    async (url) => {
      fetched.push(url)
      return answer.now()
    },
    records,
    logger,
  )
  const { authenticate } = createClientAuthentication(
    { issuer: ISSUER, takesKeysFrom: () => trusted, timeoutMs: 200 },
    cache,
    records,
    logger,
  )
  const ask = async (assertion: string, client: ClientDocument = CLAUDE, type = TYPE) =>
    (await authenticate(client, { assertion, type })).fold(
      (problem) => {
        const { code, description, status } = toWireError(problem)
        return `${status} ${code}: ${description.getOrElse(() => "")}`
      },
      () => "ok",
    )
  return { answer, ask, fetched, logger }
}

describe("a client_assertion that proves who the client is", () => {
  it("is taken as Claude sends it", async () => {
    const { ask, fetched } = setup()
    expect(await ask(await sign())).toBe("ok")
    expect(fetched).toEqual([KEYS])
  })

  it.each<[string, Record<string, unknown>, Record<string, unknown>]>([
    ["its aud in a list of one", { aud: [ISSUER] }, {}],
    ["typ JWT", {}, { typ: "JWT" }],
    ["no typ", {}, { typ: undefined }],
    ["typ with its full media type", {}, { typ: "application/client-authentication+jwt" }],
    ["no iat and no nbf", { iat: undefined, nbf: undefined }, {}],
    ["no kid, when one key fits", {}, { kid: undefined }],
  ])("is taken with %s", async (_name, claims, header) => {
    expect(await setup().ask(await sign(claims, header))).toBe("ok")
  })

  it("is taken with RS256, and with keys in the document itself", async () => {
    const { ask, fetched } = setup()
    expect(await ask(await sign({}, {}, signers.rsa))).toBe("ok")
    const inline = { ...CLAUDE, jwks: { keys: [signers.next.publicJwk] }, jwksUri: undefined }
    expect(await ask(await sign({}, {}, signers.next), inline)).toBe("ok")
    expect(fetched).toHaveLength(1)
  })

  it("allows a minute between the two clocks, and no more", async () => {
    const { ask } = setup()
    expect(await ask(await sign({ exp: seconds() - 50 }))).toBe("ok")
    expect(await ask(await sign({ iat: seconds() + 50, nbf: seconds() + 50 }))).toBe("ok")
    expect(await ask(await sign({ exp: seconds() - 70 }))).toContain("it has expired")
    expect(await ask(await sign({ iat: seconds() + 70 }))).toContain("iat is in the future")
    expect(await ask(await sign({ nbf: seconds() + 70 }))).toContain("its nbf")
  })
})

describe("a client_assertion that doesn't", () => {
  it.each<[string, Record<string, unknown>, Record<string, unknown>, string]>([
    ["another iss", { iss: "https://claude.ai/other" }, {}, "its iss"],
    ["no iss", { iss: undefined }, {}, "its iss"],
    ["another sub", { sub: "someone" }, {}, "its sub"],
    ["no sub", { sub: undefined }, {}, "its sub"],
    ["the token endpoint as aud", { aud: `${ISSUER}/oauth/token` }, {}, "its aud"],
    ["a trailing slash on aud", { aud: `${ISSUER}/` }, {}, "its aud"],
    ["two servers in aud", { aud: [ISSUER, "https://other.test"] }, {}, "more than one server"],
    ["the same server twice in aud", { aud: [ISSUER, ISSUER] }, {}, "more than one server"],
    ["an empty aud", { aud: [] }, {}, "its aud"],
    ["no aud", { aud: undefined }, {}, "its aud"],
    ["no exp", { exp: undefined }, {}, "no exp"],
    ["an exp over an hour ahead", { exp: Math.floor(Date.now() / 1000) + 7200 }, {}, "more than an hour"],
    ["no jti", { jti: undefined }, {}, "no jti"],
    ["an empty jti", { jti: "" }, {}, "no jti"],
    ["a jti that isn't text", { jti: 7 }, {}, "no jti"],
    ["an identity assertion's typ", {}, { typ: "oauth-id-jag+jwt" }, "its typ"],
    ["an access token's typ", {}, { typ: "at+jwt" }, "its typ"],
    ["a kid its keys lack", {}, { kid: "nope" }, "none of the signer's keys"],
  ])("is refused with %s", async (_name, claims, header, reason) => {
    const answered = await setup().ask(await sign(claims, header))
    expect(answered).toContain("400 invalid_client")
    expect(answered).toContain(reason)
  })

  it.each<[string, unknown]>([
    ["an object that throws when read as text", { toString: 1 }],
    ["a list", ["JWT"]],
    ["null", null],
    ["a number", 7],
  ])("is refused when its typ is %s", async (_name, typ) => {
    const [, claims, signature] = (await sign()).split(".")
    const header = Buffer.from(JSON.stringify({ alg: "ES256", kid: "k1", typ })).toString("base64url")
    expect(await setup().ask(`${header}.${claims}.${signature}`)).toContain("its typ is wrong")
  })

  it("is refused when another key made it under the same kid", async () => {
    expect(await setup().ask(await sign({}, {}, signers.stranger))).toContain("signature can't be verified")
  })

  it("is refused unsigned, or signed with a shared secret", async () => {
    const { ask } = setup()
    const part = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url")
    expect(await ask(`${part({ alg: "none", typ: "JWT" })}.${part(claimsNow())}.`)).toContain("400 invalid_client")
    const secret = new TextEncoder().encode(JSON.stringify(signers.claude.publicJwk))
    const hmac = await new SignJWT(claimsNow()).setProtectedHeader({ alg: "HS256", kid: "k1" }).sign(secret)
    expect(await ask(hmac)).toContain("400 invalid_client")
  })

  it.each(["ES384", "PS256", "EdDSA"])("is refused when signed with %s, even by the client's own key", async (alg) => {
    const { answer, ask } = setup()
    const signer = await makeSigner("other", alg)
    answer.now = () => Response.json({ keys: [signer.publicJwk] })
    expect(await ask(await sign({}, {}, signer))).toContain("400 invalid_client")
  })

  it("is refused with a key it brings along", async () => {
    const { ask } = setup()
    const { publicJwk } = signers.stranger
    expect(await ask(await sign({}, { jwk: publicJwk }, signers.stranger))).toContain("can't be verified")
    const elsewhere = await sign({}, { jku: "https://evil.example/k", kid: "x" }, signers.stranger)
    expect(await ask(elsewhere)).toContain("none of the signer's keys")
  })

  it.each(["", "x", "a.b", "a.b.c", "....", "💥.💥.💥"])("is refused when it isn't a JWT: %j", async (text) => {
    const { ask, fetched } = setup()
    expect(await ask(text)).toContain("it is not a JWT")
    expect(fetched).toHaveLength(0)
  })

  it("is refused with another client_assertion_type, or from a client that doesn't offer the method", async () => {
    const { ask, fetched } = setup()
    expect(await ask(await sign(), CLAUDE, "urn:ietf:params:oauth:client-assertion-type:saml2-bearer")).toContain(
      "client_assertion_type must be",
    )
    expect(await ask(await sign(), { ...CLAUDE, authMethods: ["none"] })).toContain("does not offer private_key_jwt")
    expect(fetched).toHaveLength(0)
  })

  it("is refused when the client's keys aren't anywhere this server accepts", async () => {
    const off = setup({ trusted: false })
    expect(await off.ask(await sign())).toContain("does not accept keys from")
    expect(await off.ask(await sign(), { ...CLAUDE, jwksUri: undefined })).toContain("names no keys")
    expect(off.fetched).toHaveLength(0)
  })
})

describe("a client_assertion used again", () => {
  const stores: ReadonlyArray<[string, () => Promise<{ again: () => TokenStore; store: TokenStore }>]> = [
    [
      "memory",
      async () => {
        const store = createMemoryStore()
        return { again: () => store, store }
      },
    ],
    [
      "disk, after a restart",
      async () => {
        const directory = await mkdtemp(join(tmpdir(), "somamcp-jti-"))
        cleanups.push(() => rm(directory, { force: true, recursive: true }))
        const open = (): TokenStore => {
          const store = createEncryptedStore(createDiskStore({ directory }), "secret")
          cleanups.push(() => store.close?.())
          return store
        }
        return { again: open, store: open() }
      },
    ],
    [
      "sealed memory",
      async () => {
        const store = createKeyedStore(createMemoryStore(), "a-key-of-at-least-32-characters-long")
        return { again: () => store, store }
      },
    ],
  ]

  it.each(stores)("is refused: %s", async (_name, open) => {
    const { again, store } = await open()
    const assertion = await sign()
    expect(await setup({ store }).ask(assertion)).toBe("ok")
    expect(await setup({ store: again() }).ask(assertion)).toContain("it was already used")
  })

  it.each(stores)("works once when sent many times at once: %s", async (_name, open) => {
    const { ask } = setup({ store: (await open()).store })
    const assertion = await sign()
    const answers = await Promise.all(Array.from({ length: 10 }, () => ask(assertion)))
    expect(answers.filter((answer) => answer === "ok")).toHaveLength(1)
  })

  it("doesn't use up another client's jti", async () => {
    const { ask } = setup()
    const jti = "shared"
    const other = "https://claude.ai/other"
    expect(await ask(await sign({ jti }))).toBe("ok")
    expect(await ask(await sign({ iss: other, jti, sub: other }), { ...CLAUDE, clientId: other })).toBe("ok")
  })

  it("isn't used up by a request that fails another check", async () => {
    const { ask } = setup()
    const jti = "kept"
    expect(await ask(await sign({ aud: "https://other.test", jti }))).toContain("its aud")
    expect(await ask(await sign({ jti }))).toBe("ok")
  })

  it("is remembered until it would be refused for its age", async () => {
    const saved: Array<number | undefined> = []
    const store = createMemoryStore()
    const spied: TokenStore = {
      ...store,
      add: (key, value, ttl) => {
        saved.push(ttl)
        expect(key).toMatch(/^used-assertion:[0-9a-f]{64}$/)
        return store.add?.(key, value, ttl) ?? Promise.resolve(false)
      },
    }
    await setup({ store: spied }).ask(await sign({ exp: seconds() + 150 }))
    expect(saved[0]).toBeGreaterThanOrEqual(209)
    expect(saved[0]).toBeLessThanOrEqual(211)
  })

  it("is remembered past the last moment it could pass, when its exp is no whole number", async () => {
    vi.useFakeTimers({ now: new Date("2026-12-19T00:00:00Z"), toFake: ["Date"] })
    const { ask } = setup()
    const start = Date.now()
    const assertion = await sign({ exp: start / 1000 + 100.9 })
    // Late in a second, so the time left rounds up to less than jose still allows.
    vi.setSystemTime(start + 990)
    expect(await ask(assertion)).toBe("ok")
    for (const after of [160_500, 160_950, 160_999, 161_001, 162_000]) {
      vi.setSystemTime(start + after)
      expect(await ask(assertion)).toContain("400 invalid_client")
    }
  })

  it.each<[string, Partial<TokenStore>]>([
    ["can't read", { get: () => Promise.reject(new Error("down")) }],
    ["can't save", { save: () => Promise.reject(new Error("down")) }],
  ])("is a server_error when the store %s its signer's keys", async (_name, broken) => {
    const { ask } = setup({ store: { ...createMemoryStore(), ...broken } })
    expect(await ask(await sign())).toContain("503 server_error")
  })

  it.each<[string, Partial<TokenStore>]>([
    ["fails", { add: () => Promise.reject(new Error("down")) }],
    [
      "throws",
      {
        add: () => {
          throw new Error("down")
        },
      },
    ],
    ["has no add", { add: undefined }],
  ])("is never let through when the store %s", async (_name, broken) => {
    const { ask, logger } = setup({ store: { ...createMemoryStore(), ...broken } })
    expect(await ask(await sign())).toContain("503 server_error")
    expect(logger.error).toHaveBeenCalledOnce()
  })
})

describe("the client's keys", () => {
  const at = (time: string) => vi.setSystemTime(new Date(time))
  const clock = () => vi.useFakeTimers({ now: new Date("2026-12-19T00:00:00Z"), toFake: ["Date"] })

  it("are fetched once while fresh, and again after", async () => {
    clock()
    const { ask, fetched } = setup()
    await ask(await sign())
    at("2026-12-19T00:59:00Z")
    expect(await ask(await sign())).toBe("ok")
    expect(fetched).toHaveLength(1)
    at("2026-12-19T01:00:01Z")
    expect(await ask(await sign())).toBe("ok")
    expect(fetched).toHaveLength(2)
  })

  it("are fetched again for a key they lack, at most every 30 seconds", async () => {
    clock()
    const { answer, ask, fetched } = setup()
    await ask(await sign())
    answer.now = () => Response.json({ keys: [signers.next.publicJwk] })
    // Just fetched, so a stranger naming made-up keys can't make this server ask over and over.
    expect(await ask(await sign({}, {}, signers.next))).toContain("none of the signer's keys")
    expect(fetched).toHaveLength(1)
    at("2026-12-19T00:00:31Z")
    expect(await ask(await sign({}, {}, signers.next))).toBe("ok")
    expect(await ask(await sign({}, { kid: "made-up" }))).toContain("none of the signer's keys")
    expect(fetched).toHaveLength(2)
    // The key its owner withdrew stopped working with the new set.
    expect(await ask(await sign())).toContain("none of the signer's keys")
  })

  it("aren't pushed out by a made-up key, while they are fresh", async () => {
    clock()
    const { answer, ask } = setup()
    await ask(await sign())
    answer.now = () => new Response(null, { status: 403 })
    at("2026-12-19T00:00:31Z")
    expect(await ask(await sign({}, { kid: "made-up" }))).toContain("none of the signer's keys")
    expect(await ask(await sign())).toBe("ok")
    at("2026-12-19T01:00:01Z")
    expect(await ask(await sign())).toContain("503 server_error")
  })

  it.each<[string, () => Promise<Response> | Response]>([
    ["can't be reached", () => Promise.reject(new Error("down"))],
    ["answer 500", () => new Response(null, { status: 500 })],
    ["never answer", () => new Promise(() => {})],
    ["answer 404", () => new Response(null, { status: 404 })],
    ["redirect", () => new Response(null, { headers: { location: "https://evil.example" }, status: 302 })],
    ["aren't JSON", () => new Response("<html>")],
    ["aren't a key set", () => Response.json({ keys: "none" })],
    ["are too long", () => Response.json({ keys: [], pad: "x".repeat(70_000) })],
  ])("make it a server_error, asked once in 10 seconds, when they %s", async (_name, broken) => {
    clock()
    const { answer, ask, fetched } = setup()
    const works = answer.now
    answer.now = broken
    const assertion = await sign()
    expect(await ask(assertion)).toContain("503 server_error")
    expect(await ask(assertion)).toContain("503 server_error")
    expect(fetched).toHaveLength(1)
    answer.now = works
    at("2026-12-19T00:00:11Z")
    expect(await ask(assertion)).toBe("ok")
  })

  it("go on working for an hour past their time while their server is down, but not once it says they're gone", async () => {
    clock()
    const { answer, ask } = setup()
    await ask(await sign())
    answer.now = () => new Response(null, { status: 503 })
    at("2026-12-19T01:59:00Z")
    expect(await ask(await sign())).toBe("ok")
    at("2026-12-19T02:00:01Z")
    expect(await ask(await sign())).toContain("503 server_error")

    const gone = setup()
    await gone.ask(await sign())
    gone.answer.now = () => new Response(null, { status: 404 })
    at("2026-12-19T03:01:00Z")
    expect(await gone.ask(await sign())).toContain("503 server_error")
  })
})
