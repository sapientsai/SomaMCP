// Clients known by a client ID metadata document: what is fetched, what is accepted, and what is kept.
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { Option } from "functype"
import { afterEach, describe, expect, it, vi } from "vitest"

import { createDiskStore, createServer } from "../../src/node/index.js"
import { createOAuthProxyProvider } from "../../src/node/oauth/index.js"
import { createClientDocuments } from "../../src/oauth/clientDocuments.js"
import { createClientRegistry } from "../../src/oauth/clients.js"
import { createRecords } from "../../src/oauth/records.js"
import type { OAuthProxyConfig } from "../../src/oauth/server.js"
import { createMemoryStore } from "../../src/oauth/stores/memory.js"
import type { TokenStore } from "../../src/oauth/stores/types.js"
import {
  authorize,
  BASE,
  CALLBACK,
  consentOf,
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
  TOKEN,
  upstreamTokens,
  wire,
} from "../node/oauth/harness.js"

/** As served on 2026-12-19. */
const CLAUDE = {
  client_id: "https://claude.ai/oauth/mcp-oauth-client-metadata",
  client_name: "Claude",
  client_uri: "https://claude.ai",
  grant_types: ["authorization_code", "refresh_token", "urn:ietf:params:oauth:grant-type:jwt-bearer"],
  redirect_uris: [CALLBACK],
  response_types: ["code"],
  token_endpoint_auth_method: "none",
}
const CLAUDE_CODE = {
  application_type: "native",
  client_id: "https://claude.ai/oauth/claude-code-client-metadata",
  client_name: "Claude Code",
  grant_types: ["authorization_code", "refresh_token"],
  redirect_uris: ["http://localhost/callback", "http://127.0.0.1/callback"],
  token_endpoint_auth_method: "none",
}
const ID = CLAUDE.client_id

const servers: TestServer[] = []
afterEach(() => {
  servers.splice(0).forEach((s) => s.close())
  vi.useRealTimers()
})

type Answer = () => Promise<Response> | Response

/** A server whose fetches go to `pages` by URL, and to a stand-in provider for tokens. */
const setup = (overrides: Partial<OAuthProxyConfig> = {}) => {
  const pages = new Map<string, Answer>([
    [ID, () => json(CLAUDE)],
    [CLAUDE_CODE.client_id, () => json(CLAUDE_CODE)],
  ])
  const fetched: Array<{ init: RequestInit; url: string }> = []
  const fetch = vi.fn(async (url: string, init: RequestInit) => {
    if (url === TOKEN) return json(upstreamTokens(1))
    fetched.push({ init, url })
    return (pages.get(url) ?? (() => json({}, 404)))()
  })
  const warn = vi.fn()
  const store = overrides.store ?? createMemoryStore()
  const server = createTestServer({ fetch, queue: () => {}, requests: [] } as never, {
    clientIdDocuments: { allow: ["claude.ai"] },
    encryptionKey: false,
    logger: { error: () => {}, warn },
    store,
    ...overrides,
  })
  servers.push(server)
  return { fetched, pages, server, store, warn }
}

const begin = (server: TestServer, clientId: string, params: Record<string, string | undefined> = {}) =>
  authorize(server, clientId, pkcePair().challenge, params)

describe("a client known by its document", () => {
  it("signs in and refreshes without registering, as Claude does", async () => {
    const { fetched, server } = setup()
    const tokens = await issueTokens(server, ID)
    expect((await server.resolve(tokens.access_token)).isSome()).toBe(true)
    const next = right(
      await server.token({ clientId: ID, grantType: "refresh_token", refreshToken: tokens.refresh_token }),
    )
    expect((await server.resolve(next.access_token)).isSome()).toBe(true)
    expect(fetched).toHaveLength(1)
    expect(fetched[0]).toMatchObject({ init: { headers: { Accept: "application/json" }, redirect: "manual" }, url: ID })
  })

  it("shows its name and the host that publishes it on the consent page", async () => {
    const { server } = setup()
    const screen = consentOf(right(await begin(server, ID)))
    expect([screen.clientName.orUndefined(), screen.publishedAt.orUndefined()]).toEqual(["Claude", "claude.ai"])
    const { client_id } = await register(server)
    expect(consentOf(right(await begin(server, client_id))).publishedAt.isNone()).toBe(true)
  })

  it("can be first seen at the token endpoint", async () => {
    const { fetched, server } = setup()
    const asked = await server.token({ clientId: ID, code: "nope", codeVerifier: "v", grantType: "authorization_code" })
    expect(wire(asked).code).toBe("invalid_grant")
    expect(fetched).toHaveLength(1)
  })

  it("works beside registered clients, which still sign in as before", async () => {
    const { fetched, server } = setup()
    const { client_id } = await register(server)
    expect((await issueTokens(server, client_id)).access_token).toBeTruthy()
    expect(fetched).toHaveLength(0)
  })

  it("may return only where its document says, and only where this server allows", async () => {
    const { pages, server } = setup()
    expect(wire(await begin(server, ID, { redirect_uri: "https://claude.ai/elsewhere" })).description).toContain(
      "not registered",
    )
    pages.set("https://claude.ai/other", () =>
      json({ ...CLAUDE, client_id: "https://claude.ai/other", redirect_uris: ["https://evil.example/cb", CALLBACK] }),
    )
    const elsewhere = await begin(server, "https://claude.ai/other", { redirect_uri: "https://evil.example/cb" })
    expect(wire(elsewhere).description).toContain("no longer allowed")
    expect((await begin(server, "https://claude.ai/other")).isRight()).toBe(true)
  })
})

describe("loopback redirects in a document", () => {
  const at = (redirect_uri: string, clientId = CLAUDE_CODE.client_id) => {
    const { server } = setup({ allowedRedirectUriPatterns: ["http://localhost:*", "http://127.0.0.1:*"] })
    return begin(server, clientId, { redirect_uri })
  }

  it.each(["http://localhost:53124/callback", "http://127.0.0.1:8080/callback", "http://localhost/callback"])(
    "match any port: %s",
    async (uri) => {
      expect((await at(uri)).isRight()).toBe(true)
    },
  )

  it.each([
    "http://localhost:53124/other",
    "http://localhost:53124/callback?x=1",
    "http://localhost:53124/callback#x",
    "http://user@localhost:53124/callback",
    "https://localhost:53124/callback",
    "http://localhost.evil.example:53124/callback",
    "http://[::1]:53124/callback",
  ])("match nothing else: %s", async (uri) => {
    expect((await at(uri)).isLeft()).toBe(true)
  })

  it("don't loosen a host that isn't loopback, or a registered client", async () => {
    const { pages, server } = setup({
      allowedRedirectUriPatterns: ["https://claude.ai:8443", "https://claude.ai", "http://localhost:*"],
    })
    expect((await begin(server, ID, { redirect_uri: CALLBACK.replace("claude.ai", "claude.ai:8443") })).isLeft()).toBe(
      true,
    )
    expect(pages.size).toBe(2)
    const { client_id } = await register(server, ["http://localhost/callback"])
    expect((await begin(server, client_id, { redirect_uri: "http://localhost:5000/callback" })).isLeft()).toBe(true)
  })

  it("are told from other hosts by the client list itself, not only by the server's patterns", () => {
    const records = createRecords(createMemoryStore())
    const settings = {
      allow: ["claude.ai"],
      authenticates: false,
      fetch: () => Promise.reject(new Error()),
      reserved: () => false,
    }
    const registry = createClientRegistry(
      records,
      [],
      { claimed: 1, unclaimed: 1 },
      { warn: () => {} },
      Option(createClientDocuments(settings, records, { warn: () => {} })),
    )
    const client = (uri: string) => ({ callbackUrl: uri, clientId: ID, redirectUris: [uri], registeredAt: new Date() })
    expect(registry.lists(client("http://localhost/cb"), "http://localhost:81/cb")).toBe(true)
    expect(registry.lists(client("http://app.example/cb"), "http://app.example:81/cb")).toBe(false)
  })

  it("carry the port through to the redirect with the code", async () => {
    const { server } = setup({ consentRequired: false })
    const toProvider = redirectOf(
      right(await begin(server, CLAUDE_CODE.client_id, { redirect_uri: "http://localhost:53124/callback" })),
    )
    const back = redirectOf(right(await server.callback(providerCallback(toProvider))))
    expect(back.origin + back.pathname).toBe("http://localhost:53124/callback")
    expect(back.searchParams.get("code")).toBeTruthy()
    expect(back.searchParams.get("iss")).toBe(BASE)
  })
})

describe("which documents are fetched", () => {
  it.each([
    ["another host", "https://evil.example/client"],
    ["a host that starts the same", "https://claude.ai.evil.example/client"],
    ["a subdomain", "https://www.claude.ai/client"],
    ["a host behind user info", "https://claude.ai@evil.example/client"],
    ["user info on the host", "https://x@claude.ai/client"],
    ["another port", "https://claude.ai:8443/client"],
    ["the default port, spelled out", "https://claude.ai:443/client"],
    ["capitals in the host", "https://Claude.ai/client"],
    ["plain http", "http://claude.ai/client"],
    ["no path", "https://claude.ai/"],
    ["no path or slash", "https://claude.ai"],
    ["dot segments", "https://claude.ai/a/../client"],
    ["encoded dot segments", "https://claude.ai/a/%2e%2e/client"],
    ["a fragment", "https://claude.ai/client#x"],
    ["an empty fragment", "https://claude.ai/client#"],
    ["a backslash", "https://claude.ai\\@evil.example/client"],
    ["a tab", "https://cla\tude.ai/client"],
    ["nothing a URL", "https://"],
  ])("none for %s, at either endpoint", async (_name, id) => {
    const { fetched, server } = setup()
    expect(wire(await begin(server, id)).code).toBe("invalid_client")
    const token = await server.token({ clientId: id, code: "c", codeVerifier: "v", grantType: "authorization_code" })
    expect(wire(token).code).toBe("invalid_client")
    expect(fetched).toHaveLength(0)
  })

  it("none when the option is unset: such an id is an unknown client", async () => {
    const { fetched, server } = setup({ clientIdDocuments: undefined })
    expect(wire(await begin(server, ID)).description).toContain("not registered")
    expect(fetched).toHaveLength(0)
    expect(server.metadata()).not.toHaveProperty("client_id_metadata_document_supported")
  })

  it("only the one document a URL on the list names", async () => {
    const { fetched, server } = setup({ clientIdDocuments: { allow: [ID] } })
    expect((await begin(server, ID)).isRight()).toBe(true)
    expect(wire(await begin(server, CLAUDE_CODE.client_id)).code).toBe("invalid_client")
    expect(fetched.map(({ url }) => url)).toEqual([ID])
  })

  it("none for this server's own address, or a server it issues tokens for", async () => {
    const { fetched, server } = setup({
      clientIdDocuments: { allow: ["mcp.test", "a.test"] },
      resources: ["https://a.test/mcp"],
    })
    expect(wire(await begin(server, "https://a.test/mcp")).description).toContain("address of a server")
    expect(fetched).toHaveLength(0)
  })

  it("one from a host with a port, when the list says so", async () => {
    const id = "https://dev.example:8443/client"
    const { pages, server } = setup({ clientIdDocuments: { allow: ["dev.example:8443"] } })
    pages.set(id, () => json({ ...CLAUDE, client_id: id }))
    expect((await begin(server, id)).isRight()).toBe(true)
  })

  it.each([
    "*.claude.ai",
    "claude.ai/",
    "https://claude.ai",
    "https://claude.ai/",
    "http://claude.ai/x",
    "Claude.ai",
    "",
    "a b",
  ])("refuses the entry %j when the server is created", (entry) => {
    expect(() => setup({ clientIdDocuments: { allow: [entry] } })).toThrow(/clientIdDocuments\.allow takes hosts/)
  })

  it("needs iss on the redirects back", () => {
    expect(() => setup({ authorizationResponseIss: false })).toThrow(/needs authorizationResponseIss/)
  })
})

describe("what a document must hold", () => {
  const key = { crv: "P-256", kty: "EC", x: "x", y: "y" }
  it.each<[string, Answer, RegExp]>([
    ["another client_id", () => json({ ...CLAUDE, client_id: `${ID}/other` }), /client_id is not its own/],
    ["no client_id", () => json({ ...CLAUDE, client_id: undefined }), /not a client's metadata/],
    ["no redirect_uris", () => json({ ...CLAUDE, redirect_uris: undefined }), /redirect_uris/],
    ["empty redirect_uris", () => json({ ...CLAUDE, redirect_uris: [] }), /redirect_uris/],
    ["a client_secret", () => json({ ...CLAUDE, client_secret: "s" }), /client_secret/],
    ["a client_secret_expires_at", () => json({ ...CLAUDE, client_secret_expires_at: 0 }), /client_secret/],
    [
      "a secret-based method",
      () => json({ ...CLAUDE, token_endpoint_auth_method: "client_secret_post" }),
      /shared secret/,
    ],
    [
      "a secret-based method beside none",
      () => json({ ...CLAUDE, token_endpoint_auth_methods_supported: ["none", "client_secret_jwt"] }),
      /shared secret/,
    ],
    [
      "only private_key_jwt",
      () => json({ ...CLAUDE, token_endpoint_auth_method: "private_key_jwt" }),
      /no authentication method/,
    ],
    [
      "a method its list lacks",
      () => json({ ...CLAUDE, token_endpoint_auth_methods_supported: ["private_key_jwt"] }),
      /not among/,
    ],
    ["no grant it can use", () => json({ ...CLAUDE, grant_types: ["client_credentials"] }), /authorization code grant/],
    ["no response type it can use", () => json({ ...CLAUDE, response_types: ["token"] }), /authorization code grant/],
    ["jwks and jwks_uri", () => json({ ...CLAUDE, jwks: { keys: [key] }, jwks_uri: "https://claude.ai/k" }), /both/],
    ["a private key", () => json({ ...CLAUDE, jwks: { keys: [{ ...key, d: "d" }] } }), /private key/],
    ["a jwks_uri elsewhere", () => json({ ...CLAUDE, jwks_uri: "https://evil.example/k" }), /jwks_uri/],
    ["a jwks_uri over http", () => json({ ...CLAUDE, jwks_uri: "http://claude.ai/k" }), /jwks_uri/],
    ["a list", () => json([CLAUDE]), /not a client's metadata/],
    ["null", () => json(null), /not a client's metadata/],
    ["something other than JSON", () => new Response("<html>"), /not JSON/],
    ["too much", () => json({ ...CLAUDE, pad: "x".repeat(6000) }), /over 5120 bytes/],
  ])("refuses one with %s, keeps none of it, and says why", async (_name, page, reason) => {
    const { fetched, pages, server } = setup()
    pages.set(ID, page)
    const refused = wire(await begin(server, ID))
    expect(refused).toMatchObject({ code: "invalid_client", status: 400 })
    expect(refused.description).toMatch(reason)
    pages.set(ID, () => json(CLAUDE))
    expect((await begin(server, ID)).isRight()).toBe(true)
    expect(fetched).toHaveLength(2)
  })

  it.each<[string, object]>([
    [
      "no grants, response types or method named",
      { grant_types: undefined, response_types: undefined, token_endpoint_auth_method: undefined },
    ],
    [
      "none among several methods",
      { token_endpoint_auth_method: undefined, token_endpoint_auth_methods_supported: ["private_key_jwt", "none"] },
    ],
    ["a jwks_uri on the list, which isn't fetched", { jwks_uri: "https://claude.ai/keys" }],
    ["members it doesn't know", { application_type: "web", x: { y: 1 } }],
  ])("accepts one with %s", async (_name, changes) => {
    const { fetched, pages, server } = setup()
    pages.set(ID, () => json({ ...CLAUDE, ...changes }))
    expect((await begin(server, ID)).isRight()).toBe(true)
    expect(fetched.map(({ url }) => url)).toEqual([ID])
  })

  it("is read as a stream, so one with no end stops at the limit", async () => {
    const { pages, server } = setup()
    const pulled = { chunks: 0 }
    pages.set(
      ID,
      () =>
        new Response(
          new ReadableStream<Uint8Array>({
            pull: (controller) => {
              pulled.chunks += 1
              controller.enqueue(new Uint8Array(1024).fill(32))
            },
          }),
        ),
    )
    expect(wire(await begin(server, ID)).description).toContain("over 5120 bytes")
    expect(pulled.chunks).toBeLessThan(10)
  })
})

describe("a document that can't be fetched", () => {
  /** Some of the document, and then a reset. */
  const dropped: Answer = () =>
    new Response(
      new ReadableStream({
        pull: (controller) => controller.error(new Error("reset")),
        start: (controller) => controller.enqueue(new TextEncoder().encode('{"client_id":')),
      }),
    )

  const DOWN: ReadonlyArray<[string, Answer, string, number]> = [
    ["the host can't be reached", () => Promise.reject(new Error("ENOTFOUND")), "server_error", 503],
    ["it answers 500", () => json({}, 500), "server_error", 503],
    ["it answers 429", () => json({}, 429), "server_error", 503],
    ["the connection drops partway", dropped, "server_error", 503],
    ["it answers 404", () => json(CLAUDE, 404), "invalid_client", 400],
    [
      "it redirects",
      () => new Response(null, { headers: { location: "https://claude.ai/elsewhere" }, status: 302 }),
      "invalid_client",
      400,
    ],
  ]

  it.each(DOWN)(
    "fails at both endpoints when %s, with no redirect to the client",
    async (_name, page, code, status) => {
      const { fetched, pages, server } = setup()
      pages.set(ID, page)
      expect(wire(await begin(server, ID))).toMatchObject({ code, status })
      const token = await server.token({ clientId: ID, code: "c", codeVerifier: "v", grantType: "authorization_code" })
      expect(wire(token)).toMatchObject({ code, status })
      expect(fetched.map(({ url }) => url)).toEqual([ID, ID])
    },
  )

  const passing = DOWN.filter(([, , , status]) => status === 503)
  it.each(passing)("uses the last good copy when %s, for a day past its time", async (_name, page) => {
    vi.useFakeTimers({ now: new Date("2026-12-19T00:00:00Z"), toFake: ["Date"] })
    const { fetched, pages, server, warn } = setup()
    expect((await begin(server, ID)).isRight()).toBe(true)
    pages.set(ID, page)
    vi.setSystemTime(new Date("2026-12-19T01:00:01Z"))
    expect((await begin(server, ID)).isRight()).toBe(true)
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("using the last one"))
    // Not asked again for a minute, so an outage doesn't cost every request a fetch.
    expect((await begin(server, ID)).isRight()).toBe(true)
    expect(fetched).toHaveLength(2)
    vi.setSystemTime(new Date("2026-12-19T01:01:02Z"))
    expect((await begin(server, ID)).isRight()).toBe(true)
    expect(fetched).toHaveLength(3)
    vi.setSystemTime(new Date("2026-12-20T01:00:01Z"))
    expect((await begin(server, ID)).isLeft()).toBe(true)
  })

  it("drops the last good copy when the document is gone or has moved", async () => {
    vi.useFakeTimers({ now: new Date("2026-12-19T00:00:00Z"), toFake: ["Date"] })
    const { pages, server } = setup()
    await begin(server, ID)
    vi.setSystemTime(new Date("2026-12-19T01:00:01Z"))
    pages.set(ID, () => json({}, 404))
    expect(wire(await begin(server, ID)).code).toBe("invalid_client")
    pages.set(ID, () => json({}, 500))
    expect(wire(await begin(server, ID)).status).toBe(503)
  })

  it("gives up on one that doesn't answer, or never finishes", async () => {
    const { pages, server } = setup()
    pages.set(ID, () => new Promise(() => {}))
    const silent = begin(server, ID)
    const { pages: slowPages, server: slowServer } = setup()
    slowPages.set(ID, () => new Response(new ReadableStream({ start: (c) => c.enqueue(new Uint8Array([123])) })))
    const started = Date.now()
    const results = await Promise.all([silent, begin(slowServer, ID)])
    expect(results.map((result) => wire(result).status)).toEqual([503, 503])
    expect(Date.now() - started).toBeLessThan(4_500)
  })

  it("forgets the last good copy when the document now says something it can't use", async () => {
    vi.useFakeTimers({ now: new Date("2026-12-19T00:00:00Z"), toFake: ["Date"] })
    const { pages, server } = setup()
    await begin(server, ID)
    vi.setSystemTime(new Date("2026-12-19T01:00:01Z"))
    pages.set(ID, () => json({ ...CLAUDE, client_id: "https://claude.ai/moved" }))
    expect((await begin(server, ID)).isLeft()).toBe(true)
    pages.set(ID, () => json({}, 500))
    expect(wire(await begin(server, ID)).status).toBe(503)
  })
})

describe("how long a document is kept", () => {
  const MINUTE = 60_000
  it.each<[string, string | undefined, number]>([
    ["an hour without a Cache-Control", undefined, 60],
    ["as long as max-age says", "public, max-age=900", 15],
    ["5 minutes at least", "max-age=1", 5],
    ["5 minutes with no-store", "no-store", 5],
    ["5 minutes with no-cache beside a max-age", "max-age=900, no-cache", 5],
    ["a day at most", "max-age=31536000", 24 * 60],
  ])("is %s", async (_name, cacheControl, minutes) => {
    const start = new Date("2026-12-19T00:00:00Z").getTime()
    vi.useFakeTimers({ now: start, toFake: ["Date"] })
    const { fetched, pages, server } = setup()
    pages.set(ID, () =>
      Response.json(CLAUDE, { headers: cacheControl === undefined ? {} : { "cache-control": cacheControl } }),
    )
    await begin(server, ID)
    vi.setSystemTime(start + minutes * MINUTE - 1000)
    await begin(server, ID)
    expect(fetched).toHaveLength(1)
    vi.setSystemTime(start + minutes * MINUTE + 1000)
    await begin(server, ID)
    expect(fetched).toHaveLength(2)
  })

  it("isn't stretched by signing in, as a registration is", async () => {
    const { store } = setup()
    const saved: Array<{ key: string; ttl?: number }> = []
    const spied: TokenStore = {
      ...store,
      save: (key, value, ttl) => {
        saved.push({ key, ttl })
        return store.save(key, value, ttl)
      },
    }
    const { server } = setup({ store: spied })
    const tokens = await issueTokens(server, ID)
    await server.token({ clientId: ID, grantType: "refresh_token", refreshToken: tokens.refresh_token })
    expect(saved.filter(({ key }) => key.startsWith("client"))).toEqual([
      { key: expect.stringMatching(/^client-document:[0-9a-f]{64}$/), ttl: 3600 + 86_400 },
    ])
  })

  it("is told apart from one whose URL the disk store would write alike", async () => {
    const directory = await mkdtemp(join(tmpdir(), "somamcp-documents-"))
    try {
      const { clientDocuments } = createRecords(createDiskStore({ directory }))
      const ids = ["https://app.example.com/dev/client", "https://app.example.com.dev/client"]
      for (const clientId of ids)
        await clientDocuments.save(
          { authMethods: ["none"], clientId, grantTypes: [], redirectUris: [`${clientId}/cb`] },
          { askedAt: new Date(), fresh: 60, keep: 60 },
        )
      const found = await Promise.all(ids.map((id) => clientDocuments.find(id)))
      expect(found.map((kept) => kept.orThrow().document.clientId)).toEqual(ids)
    } finally {
      await rm(directory, { force: true, recursive: true })
    }
  })
})

describe("credentials from a client whose document says none", () => {
  const serve = (clientIdDocuments?: OAuthProxyConfig["clientIdDocuments"]) => {
    const auth = createOAuthProxyProvider({
      allowedRedirectUriPatterns: ["https://claude.ai/*"],
      baseUrl: BASE,
      clientIdDocuments,
      consentRequired: false,
      encryptionKey: false,
      fetch: async (url) => (url === ID ? json(CLAUDE) : json(upstreamTokens(1))),
      jwtSigningKey: "k",
      logger: { error: () => {}, warn: () => {} },
      scopes: ["User.Read"],
      store: createMemoryStore(),
      upstream: {
        authorizationEndpoint: "https://l.test/a",
        clientId: "c",
        clientSecret: "s",
        name: "E",
        tokenEndpoint: TOKEN,
      },
    })
    servers.push(auth as never)
    const server = createServer({ auth, enableDashboard: false, name: "s", version: "1.0.0" })
    const send = (path: string, init?: RequestInit) => server.fetch(new Request(`${BASE}${path}`, init))
    const post = (fields: Record<string, string>, authorization?: string) =>
      send("/oauth/token", {
        body: new URLSearchParams(fields),
        headers: authorization === undefined ? {} : { authorization },
        method: "POST",
      })
    const code = async () => {
      const { challenge, verifier } = pkcePair()
      const query = new URLSearchParams({
        client_id: ID,
        code_challenge: challenge,
        code_challenge_method: "S256",
        redirect_uri: CALLBACK,
        response_type: "code",
      })
      const provider = new URL((await send(`/oauth/authorize?${query}`)).headers.get("location") ?? "about:blank")
      const back = await send(`/oauth/callback?code=c&state=${provider.searchParams.get("state") ?? ""}`)
      const issued = new URL(back.headers.get("location") ?? "about:blank").searchParams.get("code") ?? ""
      return { client_id: ID, code: issued, code_verifier: verifier, grant_type: "authorization_code" }
    }
    return { code, post, send }
  }
  const on = { allow: ["claude.ai"] }
  const basic = (secret: string) => `Basic ${Buffer.from(`${encodeURIComponent(ID)}:${secret}`).toString("base64")}`

  it("are refused on a code and on a refresh, and spend neither", async () => {
    const { code, post } = serve(on)
    const request = await code()
    const extras: ReadonlyArray<[Record<string, string>, string?]> = [
      [{ client_secret: "s" }],
      [{ client_assertion: "x.y.z", client_assertion_type: "urn:ietf:params:oauth:client-assertion-type:jwt-bearer" }],
      [{}, basic("s")],
    ]
    for (const [extra, authorization] of extras) {
      const refused = await post({ ...request, ...extra }, authorization)
      expect([refused.status, ((await refused.json()) as { error: string }).error]).toEqual([400, "invalid_client"])
    }
    const issued = await post(request, basic(""))
    expect(issued.status).toBe(200)
    const { refresh_token } = (await issued.json()) as { refresh_token: string }
    const refresh = { client_id: ID, grant_type: "refresh_token", refresh_token }
    for (const [extra, authorization] of extras)
      expect((await post({ ...refresh, ...extra }, authorization)).status).toBe(400)
    // Naming no client doesn't get around it: the token says whose it is.
    expect((await post({ client_secret: "s", grant_type: "refresh_token", refresh_token })).status).toBe(400)
    expect((await post(refresh)).status).toBe(200)
  })

  it("show in the metadata only as supported documents, with DCR still offered", async () => {
    const metadata = (await (await serve(on).send("/.well-known/oauth-authorization-server")).json()) as object
    expect(metadata).toMatchObject({
      client_id_metadata_document_supported: true,
      registration_endpoint: `${BASE}/oauth/register`,
      token_endpoint_auth_methods_supported: ["none", "client_secret_basic", "client_secret_post"],
    })
  })
})

describe("taking a client off the list", () => {
  it("ends its sessions at the next refresh, spending nothing, and putting it back revives them", async () => {
    const { server, store } = setup()
    const tokens = await issueTokens(server, ID)
    const refreshAt = (at: TestServer, clientId = ID) =>
      at.token({ clientId, grantType: "refresh_token", refreshToken: tokens.refresh_token })
    for (const allow of [[], ["other.example"]]) {
      const { fetched, server: without } = setup({ clientIdDocuments: { allow }, store })
      expect(wire(await refreshAt(without)).code).toBe("invalid_client")
      expect(wire(await refreshAt(without, "")).code).toBe("invalid_client")
      expect(fetched).toHaveLength(0)
    }
    expect((await refreshAt(setup({ store }).server)).isRight()).toBe(true)
  })

  it("also stops a sign-in under way", async () => {
    const { server, store } = setup()
    const { code, verifier } = await signIn(server, ID)
    const { server: without } = setup({ clientIdDocuments: { allow: [] }, store })
    const redeemed = await without.token({
      clientId: ID,
      code,
      codeVerifier: verifier,
      grantType: "authorization_code",
    })
    expect(wire(redeemed).code).toBe("invalid_client")
  })
})

describe("a document client FastMCP stored", () => {
  const stored = {
    callbackUrl: CALLBACK,
    clientId: ID,
    expiresAt: "2099-01-01T00:00:00.000Z",
    metadata: { client_name: "Old name" },
    redirectUris: [CALLBACK],
    registeredAt: "2026-01-01T00:00:00.000Z",
    source: "cimd",
  }

  it("is not reached by an id the disk store writes to the same file", async () => {
    const directory = await mkdtemp(join(tmpdir(), "somamcp-lookalike-"))
    const store = createDiskStore({ directory })
    try {
      await store.save(`client:${ID}`, stored)
      const look = ID.replace("https:", "https_")
      for (const clientIdDocuments of [undefined, { allow: [] }, { allow: ["claude.ai"] }]) {
        const { fetched, server } = setup({ clientIdDocuments, store })
        expect(wire(await begin(server, look)).description).toContain("not registered")
        expect(fetched).toHaveLength(0)
      }
      expect((await begin(setup({ clientIdDocuments: undefined, store }).server, ID)).isRight()).toBe(true)
    } finally {
      store.close?.()
      await rm(directory, { force: true, recursive: true })
    }
  })

  it("still works with the option unset, and is fetched anew once it is set", async () => {
    const store = createMemoryStore()
    await store.save(`client:${ID}`, stored)
    const off = setup({ clientIdDocuments: undefined, store })
    expect(consentOf(right(await begin(off.server, ID))).clientName.orUndefined()).toBe("Old name")
    expect(off.fetched).toHaveLength(0)
    const on = setup({ store })
    expect(consentOf(right(await begin(on.server, ID))).clientName.orUndefined()).toBe("Claude")
    expect(wire(await begin(setup({ clientIdDocuments: { allow: ["other.example"] }, store }).server, ID)).code).toBe(
      "invalid_client",
    )
  })
})

describe("two fetches of one document at the same moment", () => {
  const overlapping = async (slow: () => Response, fast: () => Response) => {
    vi.useFakeTimers({ now: new Date("2026-12-19T00:00:00Z"), toFake: ["Date"] })
    const { pages, server, store } = setup()
    const asked = Promise.withResolvers<void>()
    const answer = Promise.withResolvers<Response>()
    pages.set(ID, () => {
      asked.resolve()
      return answer.promise
    })
    const first = begin(server, ID)
    await asked.promise
    vi.setSystemTime(Date.now() + 100)
    pages.set(ID, fast)
    await begin(server, ID)
    vi.setSystemTime(Date.now() + 100)
    answer.resolve(slow())
    await first
    return (await createRecords(store).clientDocuments.find(ID)).map((kept) => kept.document.clientName).orUndefined()
  }

  it.each<[string, () => Response]>([
    ["an older document", () => json({ ...CLAUDE, client_name: "Old" })],
    ["a 404", () => json({}, 404)],
  ])("keep what the later one brought when the earlier one ends last, with %s", async (_name, slow) => {
    expect(await overlapping(slow, () => json({ ...CLAUDE, client_name: "New" }))).toBe("New")
  })

  it("keep nothing when the later one was told that the document is gone", async () => {
    expect(
      await overlapping(
        () => json(CLAUDE),
        () => json({}, 404),
      ),
    ).toBeUndefined()
  })
})
