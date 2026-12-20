// The JWT bearer grant: a trusted issuer's word for who a user is, traded for an access token. Over HTTP,
// as Claude sends it, with stand-ins for claude.ai, the issuer and the provider.
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { exportJWK, generateKeyPair, importJWK, jwtVerify, SignJWT } from "jose"
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest"

import { createDiskStore, createServer } from "../../src/node/index.js"
import { createOAuthProxyProvider } from "../../src/node/oauth/index.js"
import type { AccessTokenClaims, AccessTokenUser } from "../../src/oauth/accessClaims.js"
import type { AccessTokenKey } from "../../src/oauth/keys.js"
import type { OAuthProxyConfig } from "../../src/oauth/server.js"
import { createMemoryStore } from "../../src/oauth/stores/memory.js"
import type { TokenStore } from "../../src/oauth/stores/types.js"
import { BASE, CALLBACK, json, pkcePair, TOKEN, upstreamTokens } from "../node/oauth/harness.js"

const GRANT = "urn:ietf:params:oauth:grant-type:jwt-bearer"
const ASSERTION_TYPE = "urn:ietf:params:oauth:client-assertion-type:jwt-bearer"
const ISSUER = "https://identity.example/issuers/org-1"
const CONFIDENTIAL = "https://claude.ai/oauth/mcp-oauth-client-metadata/confidential_client"
const PUBLIC = "https://claude.ai/oauth/mcp-oauth-client-metadata"
const GATEWAY = "https://gateway.test/mcp"
const OTHER = "https://other.test/mcp"

type Signer = { key: CryptoKey; kid: string; publicJwk: Record<string, unknown> }
const signers = {} as Record<"client" | "issuer" | "stranger", Signer>
let accessKey: AccessTokenKey

beforeAll(async () => {
  const make = async (kid: string): Promise<Signer> => {
    const { privateKey, publicKey } = await generateKeyPair("ES256", { extractable: true })
    return { key: privateKey, kid, publicJwk: { ...(await exportJWK(publicKey)), alg: "ES256", kid, use: "sig" } }
  }
  signers.client = await make("client-1")
  signers.issuer = await make("issuer-1")
  signers.stranger = await make("issuer-1")
  const { privateKey } = await generateKeyPair("ES256", { extractable: true })
  accessKey = { ...(await exportJWK(privateKey)), alg: "ES256", kid: "access-1" } as AccessTokenKey
})

const closers: Array<() => void> = []
afterEach(() => {
  closers.splice(0).forEach((close) => close())
  vi.restoreAllMocks()
  vi.useRealTimers()
})

const now = () => Math.floor(Date.now() / 1000)
const sign = (signer: Signer, typ: string, claims: Record<string, unknown>, header: Record<string, unknown> = {}) =>
  new SignJWT(claims).setProtectedHeader({ alg: "ES256", kid: signer.kid, typ, ...header }).sign(signer.key)

/** Claude's, as recorded on 2026-12-19, with the person's details made up. */
const identity = (
  claims: Record<string, unknown> = {},
  header: Record<string, unknown> = {},
  signer = signers.issuer,
) =>
  sign(
    signer,
    "oauth-id-jag+jwt",
    {
      amr: ["mfa"],
      aud: [BASE],
      client_id: CONFIDENTIAL,
      email: "Pat@Example.test",
      exp: now() + 45,
      iat: now(),
      iss: ISSUER,
      jti: crypto.randomUUID(),
      nbf: now() - 15,
      resource: GATEWAY,
      scope: "openid User.Read",
      sub: "opaque-1",
      ...claims,
    },
    header,
  )

const proof = (claims: Record<string, unknown> = {}, header: Record<string, unknown> = {}, signer = signers.client) =>
  sign(
    signer,
    "client-authentication+jwt",
    {
      aud: BASE,
      exp: now() + 150,
      iat: now(),
      iss: CONFIDENTIAL,
      jti: crypto.randomUUID(),
      sub: CONFIDENTIAL,
      ...claims,
    },
    header,
  )

/** The app's own directory, keyed by verified address. */
const directory: AccessTokenClaims = (user) => {
  const { email } = user.claims
  return typeof email === "string" && email.toLowerCase() === "pat@example.test"
    ? { claims: { preferred_username: "pat", roles: ["reader", "writer"], sub: "person-7" } }
    : { refuse: "You have no account here." }
}

/** Fake `setTimeout`, with `AbortSignal.timeout` on the same clock: vitest leaves that one real. */
const fakeTimers = () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
  vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
    const controller = new AbortController()
    setTimeout(() => controller.abort(new DOMException("timed out", "TimeoutError")), ms)
    return controller.signal
  })
}

type Answer = () => Promise<Response> | Response

const setup = (overrides: Partial<OAuthProxyConfig> = {}) => {
  const document = (client_id: string, rest: object) =>
    json({
      client_id,
      client_name: "Claude",
      grant_types: ["authorization_code", GRANT],
      redirect_uris: [CALLBACK],
      ...rest,
    })
  const pages = new Map<string, Answer>([
    [
      CONFIDENTIAL,
      () =>
        document(CONFIDENTIAL, { jwks_uri: "https://claude.ai/jwks", token_endpoint_auth_method: "private_key_jwt" }),
    ],
    [PUBLIC, () => document(PUBLIC, { token_endpoint_auth_method: "none" })],
    ["https://claude.ai/jwks", () => json({ keys: [signers.client.publicJwk] })],
    [
      `${ISSUER}/.well-known/openid-configuration`,
      () => json({ issuer: ISSUER, jwks_uri: "https://identity.example/keys" }),
    ],
    ["https://identity.example/keys", () => json({ keys: [signers.issuer.publicJwk] })],
  ])
  const fetched: string[] = []
  const logger = { error: vi.fn(), warn: vi.fn() }
  const provider = { count: 0 }
  const seen: AccessTokenUser[] = []
  const hook = overrides.accessTokenClaims ?? directory
  const auth = createOAuthProxyProvider({
    accessTokenKeys: { signing: accessKey },
    allowedRedirectUriPatterns: ["https://claude.ai/*"],
    baseUrl: BASE,
    clientIdDocuments: { allow: ["claude.ai"] },
    consentRequired: false,
    encryptionKey: false,
    fetch: async (url) => {
      if (url === TOKEN) {
        provider.count += 1
        const idToken = `x.${Buffer.from(JSON.stringify({ email: "pat@example.test", sub: "idp-1" })).toString("base64url")}.x`
        return json({ ...upstreamTokens(provider.count), id_token: idToken })
      }
      fetched.push(url)
      return (pages.get(url) ?? (() => json({}, 404)))()
    },
    identityAssertions: { trustedIssuers: [{ issuer: ISSUER }] },
    jwtSigningKey: "a-signing-key-of-at-least-32-characters",
    logger,
    resources: [GATEWAY],
    scopes: ["openid", "offline_access", "User.Read", "Mail.Read"],
    store: createMemoryStore(),
    upstream: {
      authorizationEndpoint: "https://l.test/a",
      clientId: "c",
      clientSecret: "s",
      name: "E",
      tokenEndpoint: TOKEN,
    },
    ...overrides,
    accessTokenClaims: (user, context) => {
      seen.push(user)
      return hook(user, context)
    },
  })
  closers.push(() => auth.close?.())
  const server = createServer({ auth, enableDashboard: false, name: "s", version: "1.0.0" })
  const send = (path: string, init?: RequestInit) => server.fetch(new Request(`${BASE}${path}`, init))
  const post = async (fields: Record<string, string | undefined>, headers: Record<string, string> = {}) => {
    const given = Object.entries(fields).filter((entry): entry is [string, string] => entry[1] !== undefined)
    const res = await send("/oauth/token", { body: new URLSearchParams(given), headers, method: "POST" })
    const body = (await res.json()) as Record<string, string>
    return { body, said: `${res.status} ${body.error ?? "ok"}: ${body.error_description ?? ""}`, status: res.status }
  }
  /** Claude's token request; `fields` overrides or removes any of it. */
  const exchange = async (claims: Record<string, unknown> = {}, fields: Record<string, string | undefined> = {}) =>
    post({
      assertion: await identity(claims),
      client_assertion: await proof(),
      client_assertion_type: ASSERTION_TYPE,
      client_id: CONFIDENTIAL,
      grant_type: GRANT,
      resource: GATEWAY,
      scope: "openid User.Read",
      ...fields,
    })
  const publicJwks = async () => ((await (await send("/.well-known/jwks.json")).json()) as { keys: object[] }).keys
  const signIn = async (client_id: string) => {
    const { challenge, verifier } = pkcePair()
    const query = new URLSearchParams({
      client_id,
      code_challenge: challenge,
      code_challenge_method: "S256",
      redirect_uri: CALLBACK,
      resource: GATEWAY,
      response_type: "code",
    })
    const to = new URL((await send(`/oauth/authorize?${query}`)).headers.get("location") ?? "about:blank")
    const back = await send(`/oauth/callback?code=c&state=${to.searchParams.get("state") ?? ""}`)
    const code = new URL(back.headers.get("location") ?? "about:blank").searchParams.get("code") ?? ""
    return { client_id, code, code_verifier: verifier, grant_type: "authorization_code" }
  }
  return { auth, exchange, fetched, logger, pages, post, publicJwks, seen, send, signIn }
}

const claimsOf = async (token: string, keys: object[]) =>
  (await jwtVerify(token, await importJWK(keys[0] as never, "ES256"), { issuer: BASE, typ: "at+jwt" })).payload

describe("a good identity assertion", () => {
  it("gets an access token for the person the hook names, and no refresh token", async () => {
    const { exchange, publicJwks, seen } = setup()
    const { body, status } = await exchange()
    expect(status).toBe(200)
    expect(body).toEqual({
      access_token: expect.any(String),
      expires_in: 3600,
      scope: "User.Read",
      token_type: "Bearer",
    })
    const claims = await claimsOf(body.access_token ?? "", await publicJwks())
    expect(claims).toEqual({
      aud: GATEWAY,
      client_id: CONFIDENTIAL,
      exp: expect.any(Number),
      iat: expect.any(Number),
      iss: BASE,
      jti: expect.any(String),
      preferred_username: "pat",
      roles: ["reader", "writer"],
      scope: "User.Read",
      sub: "person-7",
      token_use: "access",
    })
    expect(Number(claims.exp) - Number(claims.iat)).toBe(3600)
    expect(seen).toEqual([
      {
        claims: expect.objectContaining({ amr: ["mfa"], email: "Pat@Example.test", sub: "opaque-1" }),
        clientId: CONFIDENTIAL,
        issuer: ISSUER,
        resource: GATEWAY,
        via: "assertion",
      },
    ])
  })

  it("gives the same iss and identity as the person's own sign-in", async () => {
    const { exchange, post, publicJwks, signIn } = setup()
    const keys = await publicJwks()
    const signedIn = await post(await signIn(PUBLIC))
    expect(signedIn.said).toContain("200")
    const [mine, theirs] = await Promise.all(
      [signedIn.body, (await exchange()).body].map((body) => claimsOf(body.access_token ?? "", keys)),
    )
    const who = ({ aud, iss, preferred_username, roles, sub }: Record<string, unknown>) => ({
      aud,
      iss,
      preferred_username,
      roles,
      sub,
    })
    expect(who(mine ?? {})).toEqual(who(theirs ?? {}))
  })

  it("is fetched for once: later ones use the kept documents and keys", async () => {
    const { exchange, fetched } = setup()
    for (const _ of [1, 2, 3]) expect((await exchange()).status).toBe(200)
    expect(fetched).toEqual([
      CONFIDENTIAL,
      "https://claude.ai/jwks",
      "https://identity.example/issuers/org-1/.well-known/openid-configuration",
      "https://identity.example/keys",
    ])
  })

  it("respects a shorter lifetimes.accessTokenMax, and doesn't go past an hour for a longer one", async () => {
    const short = await setup({ lifetimes: { accessTokenMax: 600 } }).exchange()
    expect(short.body.expires_in).toBe(600)
    const long = await setup({ lifetimes: { accessTokenMax: 7200 } }).exchange()
    expect(long.body.expires_in).toBe(3600)
  })

  it("from an issuer with a trailing slash is found at one slash, and compared as written", async () => {
    const issuer = "https://idp.example/"
    const { exchange, pages } = setup({ identityAssertions: { trustedIssuers: [{ issuer }] } })
    pages.set("https://idp.example/.well-known/openid-configuration", () =>
      json({ issuer, jwks_uri: "https://identity.example/keys" }),
    )
    expect((await exchange({ iss: issuer })).status).toBe(200)
    expect((await exchange({ iss: "https://idp.example" })).said).toContain("not an issuer this server trusts")
  })
})

describe("an identity assertion that is refused", () => {
  it.each<[string, Record<string, unknown>, string]>([
    ["an iss with another path", { iss: "https://identity.example/issuers/org-2" }, "not an issuer"],
    ["an iss with a trailing slash", { iss: `${ISSUER}/` }, "not an issuer"],
    ["no iss", { iss: undefined }, "not an issuer"],
    ["another aud", { aud: "https://other.test" }, "its aud"],
    ["two servers in aud", { aud: [BASE, "https://other.test"] }, "more than one server"],
    ["another client's client_id", { client_id: PUBLIC }, "its client_id"],
    ["no client_id", { client_id: undefined }, "its client_id"],
    ["no sub", { sub: undefined }, "no sub"],
    ["an empty sub", { sub: "" }, "no sub"],
    ["no jti", { jti: undefined }, "no jti"],
    ["no iat", { iat: undefined }, "no iat"],
    ["no exp", { exp: undefined }, "no exp"],
    ["an exp that has passed", { exp: 1 }, "expired"],
    ["an exp over an hour ahead", { exp: Math.floor(Date.now() / 1000) + 7200 }, "more than an hour"],
    ["an iat to come", { iat: Math.floor(Date.now() / 1000) + 600 }, "iat is in the future"],
    ["an nbf to come", { nbf: Math.floor(Date.now() / 1000) + 600 }, "its nbf"],
    ["a cnf", { cnf: { jkt: "x" } }, "cnf"],
    ["a cnf of null", { cnf: null }, "cnf"],
    ["a scope that isn't text", { scope: ["User.Read"] }, "its scope"],
    ["a resource this server doesn't issue for", { resource: "https://evil.example/mcp" }, "its resource"],
    ["one such resource among good ones", { resource: [GATEWAY, "https://evil.example/mcp"] }, "its resource"],
    ["an empty list of resources", { resource: [] }, "its resource"],
    ["a resource that isn't text", { resource: 7 }, "its resource"],
  ])("has %s", async (_name, claims, reason) => {
    const { exchange, seen } = setup()
    const { said } = await exchange(claims)
    expect(said).toContain("400 invalid_grant")
    expect(said).toContain(reason)
    expect(seen).toHaveLength(0)
  })

  it.each(["JWT", "client-authentication+jwt", "at+jwt", ""])("has the typ %j", async (typ) => {
    const { exchange } = setup()
    expect((await exchange({}, { assertion: await identity({}, { typ }) })).said).toContain("its typ is wrong")
  })

  it("is signed by someone else, with a shared secret, or not at all", async () => {
    const { exchange } = setup()
    const part = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url")
    const forged = await identity({}, {}, signers.stranger)
    const [, payload] = (await identity()).split(".")
    const unsigned = `${part({ alg: "none", typ: "oauth-id-jag+jwt" })}.${payload}.`
    const hmac = await new SignJWT({ iss: ISSUER })
      .setProtectedHeader({ alg: "HS256", kid: "issuer-1", typ: "oauth-id-jag+jwt" })
      .sign(new TextEncoder().encode(JSON.stringify(signers.issuer.publicJwk)))
    for (const assertion of [forged, unsigned, hmac, "a.b.c", "x"])
      expect((await exchange({}, { assertion })).said).toContain("400 invalid_grant")
    expect((await exchange({}, { assertion: undefined })).said).toContain("400 invalid_request")
  })

  it("comes from an issuer taken off the list, or never on it, with no request to it", async () => {
    const { exchange, fetched } = setup({ identityAssertions: { trustedIssuers: [{ issuer: "https://idp.example" }] } })
    expect((await exchange()).said).toContain("not an issuer this server trusts")
    expect(fetched.filter((url) => !url.startsWith("https://claude.ai/"))).toEqual([])
  })

  it("was used before, also when sent many times at once", async () => {
    const { exchange } = setup()
    const assertion = await identity()
    expect((await exchange({}, { assertion })).status).toBe(200)
    expect((await exchange({}, { assertion })).said).toContain("it was already used")
    const raced = await identity()
    const answers = await Promise.all(Array.from({ length: 8 }, () => exchange({}, { assertion: raced })))
    expect(answers.filter(({ status }) => status === 200)).toHaveLength(1)
  })

  it("was used before a restart, on the disk store", async () => {
    const directory = await mkdtemp(join(tmpdir(), "somamcp-assertions-"))
    const open = () => createDiskStore({ directory })
    const [first, second] = [open(), open()]
    try {
      const assertion = await identity()
      expect((await setup({ store: first }).exchange({}, { assertion })).status).toBe(200)
      first.close?.()
      expect((await setup({ store: second }).exchange({}, { assertion })).said).toContain("it was already used")
    } finally {
      second.close?.()
      await rm(directory, { force: true, recursive: true })
    }
  })

  it("names another tenant, as aud_tenant or as the issuer's own tenant", async () => {
    const { exchange } = setup({
      identityAssertions: { trustedIssuers: [{ audTenant: "a", issuer: ISSUER, tenant: "t" }] },
    })
    expect((await exchange({ tenant: "t" })).status).toBe(200)
    expect((await exchange({ aud_tenant: "a", tenant: "t" })).status).toBe(200)
    expect((await exchange({ aud_tenant: "b", tenant: "t" })).said).toContain("400 invalid_grant")
    expect((await exchange({ tenant: "u" })).said).toContain("400 invalid_grant")
    expect((await exchange()).said).toContain("its tenant is missing")
  })
})

describe("which server the token is for", () => {
  const audience = async (
    overrides: Partial<OAuthProxyConfig>,
    claim: unknown,
    resource: string | undefined,
  ): Promise<string> => {
    const { exchange, publicJwks } = setup(overrides)
    const { body, said, status } = await exchange({ resource: claim }, { resource })
    return status === 200 ? String((await claimsOf(body.access_token ?? "", await publicJwks())).aud) : said
  }
  const two = { resources: [GATEWAY, OTHER] }
  const withDefault = { ...two, identityAssertions: { defaultResource: OTHER, trustedIssuers: [{ issuer: ISSUER }] } }

  it.each<[string, Partial<OAuthProxyConfig>, unknown, string | undefined, string]>([
    ["the parameter's, when both name it", two, GATEWAY, GATEWAY, GATEWAY],
    ["the parameter's, without a claim", two, undefined, OTHER, OTHER],
    ["the parameter's, among several claimed", two, [GATEWAY, OTHER], OTHER, OTHER],
    ["the claim's, without a parameter", two, OTHER, undefined, OTHER],
    ["spelled as the list has it", two, "https://GATEWAY.test:443/mcp/", undefined, GATEWAY],
    ["the only one, when neither names it", {}, undefined, undefined, GATEWAY],
    ["the default, when neither names one of several", withDefault, undefined, undefined, OTHER],
    ["the default, when the claim names several with it", withDefault, [GATEWAY, OTHER], undefined, OTHER],
  ])("is %s", async (_name, overrides, claim, parameter, expected) => {
    expect(await audience(overrides, claim, parameter)).toBe(expected)
  })

  it.each<[string, Partial<OAuthProxyConfig>, unknown, string | undefined, string]>([
    ["a parameter the claim doesn't name", two, GATEWAY, OTHER, "invalid_target"],
    ["a parameter off the list, with a good claim", two, GATEWAY, "https://evil.example/mcp", "invalid_target"],
    ["a claim off the list, with a good parameter", two, "https://evil.example/mcp", GATEWAY, "invalid_grant"],
    ["neither, with several and no default", two, undefined, undefined, "invalid_target"],
    ["several claimed, with no default", two, [GATEWAY, OTHER], undefined, "invalid_target"],
    [
      "several claimed, none of them the default",
      { ...withDefault, resources: [GATEWAY, OTHER, "https://third.test/mcp"] },
      [GATEWAY, "https://third.test/mcp"],
      undefined,
      "invalid_target",
    ],
    [
      "this server's own endpoint, by parameter",
      { resources: [GATEWAY, `${BASE}/mcp`] },
      undefined,
      `${BASE}/mcp`,
      "invalid_target",
    ],
    [
      "this server's own endpoint, by claim",
      { resources: [GATEWAY, `${BASE}/mcp`] },
      `${BASE}/mcp`,
      undefined,
      "access_denied",
    ],
    [
      "this server's own endpoint, as the only one",
      { resources: [`${BASE}/mcp`] },
      undefined,
      undefined,
      "access_denied",
    ],
  ])("is refused with %s", async (_name, overrides, claim, parameter, code) => {
    expect(await audience(overrides, claim, parameter)).toContain(`400 ${code}`)
  })

  it("doesn't use up an assertion sent with the wrong one", async () => {
    const { exchange } = setup()
    const assertion = await identity()
    expect((await exchange({}, { assertion, resource: OTHER })).said).toContain("400 invalid_target")
    expect((await exchange({}, { assertion })).status).toBe(200)
  })
})

describe("what the token may carry", () => {
  it.each<[string, string | undefined, string | undefined, string]>([
    ["what both name, without openid", "openid User.Read Mail.Read", "User.Read", "User.Read"],
    ["what the request names, without a claim", undefined, "Mail.Read offline_access", "Mail.Read"],
    ["what the claim names, without a request", "Mail.Read", undefined, "Mail.Read"],
    ["the rest of the server's, when neither names any", undefined, undefined, "User.Read Mail.Read"],
    ["nothing beyond the server's", "Admin.All User.Read", "Admin.All User.Read", "User.Read"],
    ["nothing, when they share nothing", "User.Read", "Mail.Read", ""],
  ])("is %s", async (_name, claim, parameter, granted) => {
    const { exchange, publicJwks } = setup()
    const { body } = await exchange({ scope: claim }, { scope: parameter })
    expect(body.scope).toBe(granted)
    const { scope } = await claimsOf(body.access_token ?? "", await publicJwks())
    expect(scope).toBe(granted === "" ? undefined : granted)
  })
})

describe("the hook", () => {
  it("refuses with access_denied and its reason, for an unknown person", async () => {
    const { exchange } = setup()
    expect((await exchange({ email: "sam@example.test" })).said).toBe("400 access_denied: You have no account here.")
  })

  it.each<[string, AccessTokenClaims]>([
    [
      "throws",
      () => {
        throw new Error("directory down")
      },
    ],
    ["rejects", () => Promise.reject(new Error("directory down"))],
    ["returns no sub", () => ({ claims: { roles: [] } })],
    ["returns a reserved name", () => ({ claims: { aud: "x", sub: "s" } })],
    ["returns nothing usable", () => undefined as never],
  ])("makes it a server_error when it %s, never a refusal", async (_name, accessTokenClaims) => {
    const { exchange, logger } = setup({ accessTokenClaims })
    expect((await exchange()).said).toContain("503 server_error")
    expect(logger.error).toHaveBeenCalled()
  })

  it("has until 8 seconds are up, with everything before it, and the log names the step it was in", async () => {
    fakeTimers()
    const limits = vi.spyOn(globalThis, "setTimeout")
    const asked = Promise.withResolvers<void>()
    const { exchange, logger } = setup({
      accessTokenClaims: () => {
        asked.resolve()
        return new Promise(() => {})
      },
    })
    const answer = exchange()
    await asked.promise
    // Each of the four fetches got 2 seconds, inside the 8, and gave them back.
    expect(limits.mock.calls.map(([, ms]) => ms)).toEqual([8_000, 2_000, 2_000, 2_000, 2_000])
    expect(vi.getTimerCount()).toBe(1)
    await vi.advanceTimersByTimeAsync(7_999)
    expect(logger.error).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect((await answer).said).toContain("503 server_error")
    expect(logger.error).toHaveBeenCalledExactlyOnceWith(
      expect.stringMatching(
        /took over 8 seconds, so it was given up\. It was still in accessTokenClaims \(\d+ ms\), after client authentication \(\d+ ms\), checking the assertion with its issuer's keys \(\d+ ms\)\.$/,
      ),
    )
  })

  /** A hook that waits for its signal, then fails with what `failure` makes of the signal's reason. */
  const stopping = (failure: (reason: unknown) => unknown) => {
    const signals: Array<AbortSignal | undefined> = []
    const asked = Promise.withResolvers<void>()
    const hook: AccessTokenClaims = (_user, { signal }) =>
      new Promise((_resolve, reject) => {
        signals.push(signal)
        signal?.addEventListener("abort", () => reject(failure(signal.reason) as Error))
        asked.resolve()
      })
    return { asked: asked.promise, hook, signals }
  }

  it.each<[string, (reason: unknown) => unknown]>([
    ["as fetch does, with the signal's reason", (reason) => reason],
    ["as Node's own calls do, with an AbortError", () => Object.assign(new Error("stopped"), { name: "AbortError" })],
  ])("can stop when the time is up, %s, and the log says so once", async (_name, failure) => {
    fakeTimers()
    const { asked, hook, signals } = stopping(failure)
    const { exchange, logger } = setup({ accessTokenClaims: hook })
    const answer = exchange()
    await asked
    await vi.advanceTimersByTimeAsync(7_999)
    expect(signals.map((signal) => signal?.aborted)).toEqual([false])
    await vi.advanceTimersByTimeAsync(1)
    expect((await answer).said).toContain("503 server_error")
    expect(signals.map((signal) => signal?.aborted)).toEqual([true])
    expect(logger.error).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("still in accessTokenClaims ("))
  })

  it("still has a failure of its own logged after the give-up, which may say what was slow", async () => {
    fakeTimers()
    const { asked, hook } = stopping(() => new Error("directory down"))
    const { exchange, logger } = setup({ accessTokenClaims: hook })
    const answer = exchange()
    await asked
    await vi.advanceTimersByTimeAsync(8_000)
    await answer
    expect(logger.error.mock.calls.map(([said]) => String(said))).toEqual([
      expect.stringContaining("took over 8 seconds"),
      expect.stringContaining("accessTokenClaims failed"),
    ])
  })

  it("has an AbortError of its own logged while there is time", async () => {
    const { exchange, logger } = setup({
      accessTokenClaims: () => Promise.reject(Object.assign(new Error("stopped"), { name: "AbortError" })),
    })
    expect((await exchange()).said).toContain("503 server_error")
    expect(logger.error).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining("accessTokenClaims failed"),
      expect.anything(),
    )
  })

  it("is never told to stop once it has answered in time", async () => {
    fakeTimers()
    const signals: Array<AbortSignal | undefined> = []
    const { exchange } = setup({
      accessTokenClaims: (user, context) => {
        signals.push(context.signal)
        return directory(user, context)
      },
    })
    expect((await exchange()).status).toBe(200)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(signals.map((signal) => signal?.aborted)).toEqual([false])
  })

  it("names the step when the store, and not the hook, is what hangs", async () => {
    fakeTimers()
    const asked = Promise.withResolvers<void>()
    // The client's own assertion is recorded first, and then the person's hangs.
    const add = vi
      .fn<() => Promise<boolean>>()
      .mockResolvedValueOnce(true)
      .mockImplementation(() => {
        asked.resolve()
        return new Promise(() => {})
      })
    const { exchange, logger } = setup({ store: { ...createMemoryStore(), add } })
    const answer = exchange()
    await asked.promise
    await vi.advanceTimersByTimeAsync(8_000)
    expect((await answer).said).toContain("503 server_error")
    expect(logger.error).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining("still in recording the assertion as used ("),
    )
  })

  it.each<[string, AccessTokenClaims]>([
    ["throws", () => Promise.reject(new Error("directory down"))],
    ["gives no sub", () => ({ claims: {} })],
    ["refuses", () => ({ refuse: "Not yet." })],
  ])("leaves the assertion good for another try when the hook %s", async (_name, failing) => {
    const hook = vi.fn<AccessTokenClaims>(directory).mockImplementationOnce(failing)
    const { exchange } = setup({ accessTokenClaims: hook })
    const assertion = await identity()
    expect((await exchange({}, { assertion })).status).not.toBe(200)
    expect((await exchange({}, { assertion })).status).toBe(200)
    expect((await exchange({}, { assertion })).said).toContain("it was already used")
  })

  it("leaves the assertion good for another try when the hook answers after the give-up", async () => {
    fakeTimers()
    const asked = Promise.withResolvers<void>()
    const late = Promise.withResolvers<void>()
    const hook = vi.fn<AccessTokenClaims>(directory).mockImplementationOnce(async (user) => {
      asked.resolve()
      await late.promise
      return directory(user, {})
    })
    const store = createMemoryStore()
    const add = vi.spyOn(store, "add" as never)
    const { exchange } = setup({ accessTokenClaims: hook, store })
    const assertion = await identity()
    const answer = exchange({}, { assertion })
    await asked.promise
    await vi.advanceTimersByTimeAsync(8_000)
    expect((await answer).said).toContain("503 server_error")
    late.resolve()
    await vi.advanceTimersByTimeAsync(0)
    // Only the client's own proof was recorded.
    expect(add).toHaveBeenCalledOnce()
    expect((await exchange({}, { assertion })).status).toBe(200)
  })

  it("leaves the assertion good for another try when the store answers after the give-up", async () => {
    fakeTimers()
    const asked = Promise.withResolvers<void>()
    const late = Promise.withResolvers<void>()
    const store = createMemoryStore()
    const add = vi
      .fn<NonNullable<TokenStore["add"]>>(async (...args) => (await store.add?.(...args)) === true)
      .mockImplementationOnce(async (...args) => (await store.add?.(...args)) === true)
      .mockImplementationOnce(async (...args) => {
        asked.resolve()
        await late.promise
        return (await store.add?.(...args)) === true
      })
    const deleted = Promise.withResolvers<void>()
    const { exchange } = setup({
      store: { ...store, add, delete: (key) => store.delete(key).then(() => deleted.resolve()) },
    })
    const assertion = await identity()
    const answer = exchange({}, { assertion })
    await asked.promise
    await vi.advanceTimersByTimeAsync(8_000)
    expect((await answer).said).toContain("503 server_error")
    late.resolve()
    await deleted.promise
    expect((await exchange({}, { assertion })).status).toBe(200)
    expect((await exchange({}, { assertion })).said).toContain("it was already used")
  })

  it("leaves the assertion good for another try when the time runs out while the token is signed", async () => {
    fakeTimers()
    const signing = Promise.withResolvers<void>()
    const late = Promise.withResolvers<void>()
    const released = Promise.withResolvers<void>()
    const store = createMemoryStore()
    const { exchange } = setup({
      accessTokenClaims: (user) => {
        const real = crypto.subtle.sign.bind(crypto.subtle)
        vi.spyOn(crypto.subtle, "sign").mockImplementationOnce(async (...args: Parameters<typeof real>) => {
          signing.resolve()
          await late.promise
          return real(...args)
        })
        return directory(user, {})
      },
      store: { ...store, delete: (key) => store.delete(key).then(() => released.resolve()) },
    })
    const assertion = await identity()
    const answer = exchange({}, { assertion })
    await signing.promise
    await vi.advanceTimersByTimeAsync(8_000)
    expect((await answer).said).toContain("503 server_error")
    late.resolve()
    await released.promise
    expect((await exchange({}, { assertion })).status).toBe(200)
  })

  it("can't get two tokens for one assertion by running past its last moment", async () => {
    vi.useFakeTimers({ now: Date.now(), toFake: ["Date"] })
    const turns = [Promise.withResolvers<void>(), Promise.withResolvers<void>()]
    const asked = [Promise.withResolvers<void>(), Promise.withResolvers<void>()]
    const count = { now: 0 }
    const { exchange } = setup({
      accessTokenClaims: async (user) => {
        const turn = count.now++
        asked[turn]?.resolve()
        await turns[turn]?.promise
        return directory(user, {})
      },
    })
    // Dead, skew included, two seconds from now.
    const assertion = await identity({ exp: now() - 58, iat: now() - 100, nbf: now() - 100 })
    const answers = [exchange({}, { assertion }), exchange({}, { assertion })]
    await Promise.all(asked.map(({ promise }) => promise))
    vi.setSystemTime(Date.now() + 3_000)
    turns[0]?.resolve()
    const first = await Promise.race(answers)
    expect(first.status).toBe(200)
    vi.setSystemTime(Date.now() + 4_000)
    turns[1]?.resolve()
    expect((await Promise.all(answers)).map(({ status }) => status).sort()).toEqual([200, 400])
  })

  it("is not asked once the exchange was given up", async () => {
    fakeTimers()
    const reading = Promise.withResolvers<void>()
    const late = Promise.withResolvers<void>()
    const store = createMemoryStore()
    const { exchange, seen } = setup({
      store: {
        ...store,
        // The last thing read before the hook: the issuer's keys.
        save: async (key, value, ttl) => {
          await store.save(key, value, ttl)
          if ((value as { url?: string }).url !== "https://identity.example/keys") return
          reading.resolve()
          await late.promise
        },
      },
    })
    const answer = exchange()
    await reading.promise
    await vi.advanceTimersByTimeAsync(8_000)
    expect((await answer).said).toContain("503 server_error")
    late.resolve()
    // Time enough to check the signature and go on to the hook, if it would.
    vi.useRealTimers()
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(seen).toEqual([])
  })

  // It once logged that it gave up 8 seconds after every exchange, however fast (#166).
  it.each<[string, Record<string, string>, string]>([
    ["succeeds", {}, "200 ok"],
    ["is refused", { client_assertion: "not-a-jwt" }, "400 invalid_client"],
  ])("leaves no timer, and logs nothing later, when the exchange %s in time", async (_name, fields, said) => {
    fakeTimers()
    const { exchange, logger } = setup()
    expect((await exchange({}, fields)).said).toContain(said)
    expect(vi.getTimerCount()).toBe(0)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(logger.error).not.toHaveBeenCalled()
    expect(logger.warn).not.toHaveBeenCalled()
  })
})

describe("the issuer's documents", () => {
  const DISCOVERY = `${ISSUER}/.well-known/openid-configuration`
  it.each<[string, string, Answer]>([
    [
      "names another issuer",
      DISCOVERY,
      () => json({ issuer: "https://evil.example", jwks_uri: "https://identity.example/keys" }),
    ],
    ["has keys over plain http", DISCOVERY, () => json({ issuer: ISSUER, jwks_uri: "http://identity.example/keys" })],
    ["has no jwks_uri", DISCOVERY, () => json({ issuer: ISSUER })],
    ["is a list", DISCOVERY, () => json([])],
    ["redirects", DISCOVERY, () => new Response(null, { headers: { location: "https://evil.example" }, status: 302 })],
    ["is down", DISCOVERY, () => json({}, 500)],
    ["has keys that are down", "https://identity.example/keys", () => json({}, 500)],
    ["never answers", DISCOVERY, () => new Promise(() => {})],
  ])("make it a server_error when the discovery document %s", async (_name, url, broken) => {
    const { exchange, fetched, pages } = setup()
    // Good keys where they must not be fetched from, so only the rule can stop them.
    for (const host of ["http://identity.example/keys", "https://evil.example"])
      pages.set(host, () => json({ keys: [signers.issuer.publicJwk] }))
    pages.set(url, broken)
    expect((await exchange()).said).toContain("503 server_error")
    expect(fetched).not.toContain("http://identity.example/keys")
    expect(fetched).not.toContain("https://evil.example")
  })
})

describe("who may use the grant", () => {
  it("is a client that signs for itself, and no other", async () => {
    const { exchange, post, seen, send } = setup()
    const none = { client_assertion: undefined, client_assertion_type: undefined }
    const registered = (await (
      await send("/oauth/register", {
        body: JSON.stringify({ redirect_uris: [CALLBACK], token_endpoint_auth_method: "private_key_jwt" }),
        headers: { "content-type": "application/json" },
        method: "POST",
      })
    ).json()) as { client_id: string; client_secret: string; token_endpoint_auth_method: string }
    expect(registered.token_endpoint_auth_method).toBe("none")
    const refused = [
      await exchange({}, none),
      await exchange({ client_id: PUBLIC }, { ...none, client_id: PUBLIC }),
      await exchange({ client_id: PUBLIC }, { client_id: PUBLIC }),
      await exchange({ client_id: registered.client_id }, { ...none, client_id: registered.client_id }),
      await exchange(
        { client_id: registered.client_id },
        { client_id: registered.client_id, client_secret: registered.client_secret },
      ),
      await exchange({}, { client_id: undefined }),
      await exchange({}, { client_assertion: await proof({}, {}, signers.stranger) }),
      await exchange({}, { client_secret: "s" }),
      await exchange({}, { client_assertion: await identity() }),
    ]
    for (const { said } of refused) expect(said).toContain("400 invalid_client")
    expect(seen).toHaveLength(0)
    // The client is checked before the assertion, so nothing is said about the assertion.
    expect((await post({ client_id: CONFIDENTIAL, grant_type: GRANT })).said).toContain("400 invalid_client")
  })

  it("is told the grant is unknown when identityAssertions is unset", async () => {
    const { exchange, fetched, send } = setup({ identityAssertions: undefined })
    expect((await exchange()).said).toContain("400 unsupported_grant_type")
    expect(fetched).toEqual([])
    const metadata = await (await send("/.well-known/oauth-authorization-server")).json()
    expect(metadata).toMatchObject({
      grant_types_supported: ["authorization_code", "refresh_token"],
      token_endpoint_auth_methods_supported: ["none", "client_secret_basic", "client_secret_post"],
    })
    expect(metadata).not.toHaveProperty("authorization_grant_profiles_supported")
    expect(metadata).not.toHaveProperty("token_endpoint_auth_signing_alg_values_supported")
  })

  it("can read in the metadata that it is on offer, beside signing in", async () => {
    expect(await (await setup().send("/.well-known/oauth-authorization-server")).json()).toMatchObject({
      authorization_endpoint: `${BASE}/oauth/authorize`,
      authorization_grant_profiles_supported: ["urn:ietf:params:oauth:grant-profile:id-jag"],
      client_id_metadata_document_supported: true,
      grant_types_supported: ["authorization_code", "refresh_token", GRANT],
      token_endpoint_auth_methods_supported: ["none", "client_secret_basic", "client_secret_post", "private_key_jwt"],
      token_endpoint_auth_signing_alg_values_supported: ["ES256", "RS256"],
    })
  })
})

describe("the ordinary sign-in of a client whose document has private_key_jwt", () => {
  const proved = async () => ({ client_assertion: await proof(), client_assertion_type: ASSERTION_TYPE })

  it("needs the proof for a code, for a refresh, and for a refresh sent again", async () => {
    const { post, signIn } = setup()
    const request = await signIn(CONFIDENTIAL)
    expect((await post(request)).said).toContain("400 invalid_client")
    const issued = await post({ ...request, ...(await proved()) })
    expect(issued.status).toBe(200)
    const refresh = { grant_type: "refresh_token", refresh_token: issued.body.refresh_token }
    expect((await post({ ...refresh, client_id: CONFIDENTIAL })).said).toContain("400 invalid_client")
    // The client the token was issued to must prove itself, not the one the request names or leaves out.
    expect((await post(refresh)).said).toContain("400 invalid_client")
    expect((await post({ ...refresh, client_id: PUBLIC })).said).toContain("400 invalid_client")
    const next = await post({ ...refresh, client_id: CONFIDENTIAL, ...(await proved()) })
    expect(next.status).toBe(200)
    expect((await post({ ...refresh, client_id: CONFIDENTIAL })).said).toContain("400 invalid_client")
    const again = await post({ ...refresh, client_id: CONFIDENTIAL, ...(await proved()) })
    expect(again.body).toEqual(next.body)
  })

  it("is refused once the server stops offering the method, kept document or not", async () => {
    const store = createMemoryStore()
    const on = setup({ store })
    const issued = await on.post({ ...(await on.signIn(CONFIDENTIAL)), ...(await proved()) })
    const refresh = { client_id: CONFIDENTIAL, grant_type: "refresh_token", refresh_token: issued.body.refresh_token }
    const off = setup({ identityAssertions: undefined, store })
    const page = off.pages.get(CONFIDENTIAL)
    // First while the document can't be fetched: the kept one must not stand in for it.
    off.pages.set(CONFIDENTIAL, () => json({}, 500))
    expect((await off.post(refresh)).said).toContain("503 server_error")
    off.pages.set(CONFIDENTIAL, page ?? (() => json({}, 404)))
    expect((await off.post(refresh)).said).toContain("400 invalid_client")
    expect((await on.post({ ...refresh, ...(await proved()) })).status).toBe(200)
  })

  it("is refused once the server can't read documents at all, with or without a proof", async () => {
    const store = createMemoryStore()
    const on = setup({ store })
    const issued = await on.post({ ...(await on.signIn(CONFIDENTIAL)), ...(await proved()) })
    const used = { client_id: CONFIDENTIAL, grant_type: "refresh_token", refresh_token: issued.body.refresh_token }
    const next = await on.post({ ...used, ...(await proved()) })
    const live = { ...used, refresh_token: next.body.refresh_token }
    const off = setup({ clientIdDocuments: undefined, identityAssertions: undefined, store })
    // The live token, the used one inside its retry window, and each with no client or a proof nobody can check.
    for (const request of [live, used, { ...live, client_id: undefined }, { ...live, ...(await proved()) }])
      expect((await off.post(request)).said).toContain("400 invalid_client")
    expect((await on.post({ ...live, ...(await proved()) })).status).toBe(200)
  })

  it("leaves a public client's refresh alone without identityAssertions: its host isn't asked", async () => {
    const { fetched, pages, post, signIn } = setup({ identityAssertions: undefined })
    vi.useFakeTimers({ now: Date.now(), toFake: ["Date"] })
    const issued = await post(await signIn(PUBLIC))
    const asked = fetched.length
    vi.setSystemTime(Date.now() + 2 * 3_600_000)
    pages.set(PUBLIC, () => json({}, 403))
    const refresh = { client_id: PUBLIC, grant_type: "refresh_token", refresh_token: issued.body.refresh_token }
    expect((await post({ ...refresh, client_secret: "s" })).said).toContain("400 invalid_client")
    expect((await post(refresh)).status).toBe(200)
    expect(fetched).toHaveLength(asked)
  })

  it("is refused at the start when the document names no keys", async () => {
    const { pages, send } = setup()
    pages.set(CONFIDENTIAL, () =>
      json({ client_id: CONFIDENTIAL, redirect_uris: [CALLBACK], token_endpoint_auth_method: "private_key_jwt" }),
    )
    const query = new URLSearchParams({ client_id: CONFIDENTIAL, redirect_uri: CALLBACK, response_type: "code" })
    expect(await (await send(`/oauth/authorize?${query}`)).text()).toContain("names no keys")
  })

  it("uses the proof when the document offers none as well", async () => {
    const store = createMemoryStore()
    const { pages, post, signIn } = setup({ store })
    const both = "https://claude.ai/both"
    const page = () =>
      json({
        client_id: both,
        jwks_uri: "https://claude.ai/jwks",
        redirect_uris: [CALLBACK],
        token_endpoint_auth_methods_supported: ["none", "private_key_jwt"],
      })
    pages.set(both, page)
    const request = await signIn(both)
    expect((await post(request)).said).toContain("400 invalid_client")
    const client_assertion = await proof({ iss: both, sub: both })
    const issued = await post({ ...request, client_assertion, client_assertion_type: ASSERTION_TYPE })
    expect(issued.status).toBe(200)
    // Settling on none later doesn't open a token that was got with a proof.
    const refresh = { client_id: both, grant_type: "refresh_token", refresh_token: issued.body.refresh_token }
    const off = setup({ identityAssertions: undefined, store })
    off.pages.set(both, page)
    expect((await off.post(refresh)).said).toContain("400 invalid_client")
    const again = { client_assertion: await proof({ iss: both, sub: both }), client_assertion_type: ASSERTION_TYPE }
    expect((await post({ ...refresh, ...again })).status).toBe(200)
  })

  it("changes nothing for a public client, or a registered one", async () => {
    const { post, send, signIn } = setup()
    const { client_id } = (await (
      await send("/oauth/register", {
        body: JSON.stringify({ redirect_uris: [CALLBACK] }),
        headers: { "content-type": "application/json" },
        method: "POST",
      })
    ).json()) as { client_id: string }
    for (const id of [PUBLIC, client_id]) {
      const issued = await post(await signIn(id))
      expect(issued.status).toBe(200)
      const refreshed = await post({
        client_id: id,
        grant_type: "refresh_token",
        refresh_token: issued.body.refresh_token,
      })
      expect(refreshed.status).toBe(200)
    }
  })
})

describe("the token it issues", () => {
  it("opens nothing on this server, which has no provider's tokens for it", async () => {
    const { auth, exchange } = setup()
    const { body } = await exchange()
    expect(await auth.sessionFor(body.access_token ?? "", GATEWAY)).toBeUndefined()
    expect(await auth.sessionFor(body.access_token ?? "")).toBeUndefined()
  })
})

describe("creating the server", () => {
  const trustedIssuers = [{ issuer: ISSUER }]
  it.each<[string, Partial<OAuthProxyConfig>, RegExp]>([
    ["without resources", { resources: undefined }, /resources/],
    ["without accessTokenKeys", { accessTokenKeys: undefined }, /accessTokenKeys/],
    ["without clientIdDocuments", { clientIdDocuments: undefined }, /clientIdDocuments/],
    ["with no issuer", { identityAssertions: { trustedIssuers: [] } }, /a trusted issuer/],
    [
      "with an issuer over http",
      { identityAssertions: { trustedIssuers: [{ issuer: "http://idp.example" }] } },
      /https URLs/,
    ],
    [
      "with an issuer that isn't a URL",
      { identityAssertions: { trustedIssuers: [{ issuer: "claude" }] } },
      /https URLs/,
    ],
    [
      "with an issuer twice",
      { identityAssertions: { trustedIssuers: [...trustedIssuers, ...trustedIssuers] } },
      /once/,
    ],
    [
      "with a default off the list",
      { identityAssertions: { defaultResource: OTHER, trustedIssuers } },
      /defaultResource/,
    ],
    ["with a store that can't add", { store: { ...createMemoryStore(), add: undefined } }, /a store with add/],
    [
      "with an encrypted store that can't add",
      { encryptionKey: "k", store: { ...createMemoryStore(), add: undefined } },
      /a store with add/,
    ],
  ])("throws %s", (_name, overrides, message) => {
    expect(() => setup(overrides)).toThrow(message)
  })

  it("throws without the hook", () => {
    expect(() =>
      createOAuthProxyProvider({
        accessTokenKeys: { signing: accessKey },
        baseUrl: BASE,
        clientIdDocuments: { allow: ["claude.ai"] },
        identityAssertions: { trustedIssuers },
        jwtSigningKey: "k",
        logger: { error: () => {}, warn: () => {} },
        resources: [GATEWAY],
        scopes: ["openid"],
        upstream: {
          authorizationEndpoint: "https://l.test/a",
          clientId: "c",
          clientSecret: "s",
          name: "E",
          tokenEndpoint: TOKEN,
        },
      }),
    ).toThrow(/accessTokenClaims, which alone decides/)
  })

  it("warns that acceptSignIn doesn't run, and that memory forgets", () => {
    const { logger } = setup({ acceptSignIn: () => undefined, store: undefined })
    const warned = logger.warn.mock.calls.map(([text]) => String(text)).join("\n")
    expect(warned).toContain("acceptSignIn doesn't run for identityAssertions")
    expect(warned).toContain("used assertions are forgotten on restart")
    expect(setup().logger.warn).not.toHaveBeenCalled()
  })
})
