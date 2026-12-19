// somamcp/cloudflare's Durable Object store, inside workerd with no nodejs_compat. Two Workers
// share one object class, as two isolates of a deployed Worker would: a sign-in started on one
// is finished on the other, which a per-isolate memory store can't do.
import { createHash, randomBytes } from "node:crypto"
import { request as httpRequest } from "node:http"

import { convertV4MiniflareOptions, Miniflare } from "miniflare"
import { afterAll, beforeAll, describe, expect, it } from "vitest"

import { connectModern, type Fetchable, withHeader } from "../backend/sdk-clients.js"
import { bundleWorker } from "./harness.js"

const BASE = "https://mcp.test"
const CALLBACK = "https://claude.ai/api/mcp/auth_callback"

let mf: Miniflare

beforeAll(async () => {
  const script = await bundleWorker("./store-worker.ts")
  const worker = (name: string, scriptName?: string) => ({
    compatibilityDate: "2026-07-01",
    compatibilityFlags: [],
    durableObjects: { OAUTH_STORE: { className: "TestStoreObject", scriptName, useSQLite: true } },
    modules: true,
    name,
    script,
  })
  // Miniflare 5 takes Wrangler-shaped options; the flat ones above go through its own converter.
  mf = new Miniflare(convertV4MiniflareOptions({ workers: [worker("a"), worker("b", "a")] }))
  await mf.ready
}, 120_000)

afterAll(async () => {
  await mf?.dispose()
})

type Name = "a" | "b"

const send = async (name: Name, url: string, init: RequestInit = {}): Promise<Response> => {
  // Miniflare types its worker's fetch against its own Request; the call itself is plain fetch.
  const worker = (await mf.getWorker(name)) as unknown as { fetch: (url: string, init: unknown) => Promise<Response> }
  return worker.fetch(url, { ...init, redirect: "manual" })
}

const op = async (body: Record<string, unknown>, name: Name = "a"): Promise<unknown> => {
  const res = await send(name, "https://store.test/", { body: JSON.stringify(body), method: "POST" })
  return ((await res.json()) as { result: unknown }).result
}

const form = (fields: Record<string, string>): RequestInit => ({
  body: new URLSearchParams(fields).toString(),
  headers: { "content-type": "application/x-www-form-urlencoded" },
  method: "POST",
})

const fetchable = (name: Name): Fetchable => ({
  fetch: async (request) => {
    const body = request.method === "GET" || request.method === "HEAD" ? undefined : await request.arrayBuffer()
    const res = await send(name, request.url, {
      body,
      headers: Object.fromEntries(request.headers),
      method: request.method,
    })
    return new Response(res.body, { headers: Object.fromEntries(res.headers), status: res.status })
  },
})

const locationOf = (res: Response): URL => new URL(res.headers.get("location") ?? "about:blank")

describe("the Durable Object store", () => {
  it("saves, reads, deletes, and round-trips JSON", async () => {
    await op({ key: "k1", op: "save", value: { a: [1, "two"], b: null } })
    expect(await op({ key: "k1", op: "get" })).toEqual({ a: [1, "two"], b: null })
    expect(await op({ key: "k1", op: "get" }, "b")).toEqual({ a: [1, "two"], b: null })
    await op({ key: "k1", op: "delete" })
    expect(await op({ key: "k1", op: "get" })).toBeNull()
  })

  it("adds a key once when requests on both Workers ask at the same moment", async () => {
    const batches = await Promise.all(
      Array.from({ length: 6 }, (_, i) =>
        op({ count: 4, key: "jti-1", op: "addMany", ttl: 60 }, i % 2 === 0 ? "a" : "b"),
      ),
    )
    expect((batches as ReadonlyArray<ReadonlyArray<boolean>>).flat().filter(Boolean)).toHaveLength(1)
    expect(await op({ key: "jti-1", op: "add", value: "again" }, "b")).toBe(false)
  })

  it("adds over a record that has expired but not been swept", async () => {
    await op({ key: "jti-2", op: "plantExpired" })
    expect(await op({ key: "jti-2", op: "add", ttl: 60, value: "new" })).toBe(true)
    expect(await op({ key: "jti-2", op: "get" })).toBe("new")
  })

  it.each(["add", "save"])("records nothing when %s can't schedule the sweep, and says so", async (write) => {
    const key = `unswept-${write}`
    await op({ op: "breakAlarm", value: true })
    expect(await op({ key, op: write, ttl: 60, value: "first" })).toEqual({
      failed: expect.stringContaining("no alarm"),
    })
    await op({ op: "breakAlarm", value: false })
    expect(await op({ key, op: "get" })).toBeNull()
    await op({ key, op: write, ttl: 60, value: "second" })
    expect(await op({ key, op: "get" })).toBe("second")
  })

  it("takes a value once when one request asks many times at once", async () => {
    await op({ key: "code-1", op: "save", value: "secret" })
    const takes = (await op({ count: 24, key: "code-1", op: "takeMany" })) as ReadonlyArray<unknown>
    expect(takes.filter((value) => value !== null)).toEqual(["secret"])
  })

  it("takes a value once when requests on both Workers ask at the same moment", async () => {
    await op({ key: "code-2", op: "save", value: "secret" })
    const batches = await Promise.all(
      Array.from({ length: 6 }, (_, i) => op({ count: 4, key: "code-2", op: "takeMany" }, i % 2 === 0 ? "a" : "b")),
    )
    expect((batches as ReadonlyArray<ReadonlyArray<unknown>>).flat().filter((value) => value !== null)).toEqual([
      "secret",
    ])
  })

  it("hides a record that has expired but not yet been swept, as when an alarm runs late", async () => {
    await op({ key: "stale", op: "plantExpired" })
    expect(await op({ key: "stale", op: "get" })).toBeNull()
    expect(await op({ key: "stale", op: "take" })).toBeNull()
  })

  it("hides an expired value from get and take, keeps one saved with no ttl, and sweeps expired rows", async () => {
    await op({ key: "short", op: "save", ttl: 1, value: 1 })
    await op({ key: "forever", op: "save", ttl: 0, value: 2 })
    const before = (await op({ op: "rows" })) as number
    await new Promise((resolve) => setTimeout(resolve, 1100))
    expect(await op({ key: "short", op: "get" })).toBeNull()
    expect(await op({ key: "short", op: "take" })).toBeNull()
    expect(await op({ key: "forever", op: "get" })).toBe(2)
    await op({ key: "short", op: "save", ttl: 1, value: 1 })
    await new Promise((resolve) => setTimeout(resolve, 1100))
    await op({ op: "cleanup" })
    expect(await op({ op: "rows" })).toBe(before - 1)
  })

  it("spreads keys over shards and still finds each one", async () => {
    const keys = Array.from({ length: 12 }, (_, i) => `shard-key-${i}`)
    await Promise.all(keys.map((key, i) => op({ key, op: "save", sharded: true, value: i })))
    expect(await Promise.all(keys.map((key) => op({ key, op: "get", sharded: true }, "b")))).toEqual(
      keys.map((_, i) => i),
    )
    await op({ op: "cleanup", sharded: true })
  })
})

type Tokens = { access_token: string; refresh_token: string }

/** A client registered on one Worker and signed in across both, as in the test below. */
const signIn = async (): Promise<{
  first: Tokens
  code: string
  tokenRequest: (f: Record<string, string>) => RequestInit
  verifier: string
}> => {
  const registered = await send("a", `${BASE}/oauth/register`, {
    body: JSON.stringify({ client_name: "Claude", redirect_uris: [CALLBACK] }),
    headers: { "content-type": "application/json" },
    method: "POST",
  })
  expect(registered.status).toBe(201)
  const client = (await registered.json()) as { client_id: string; client_secret: string }

  const verifier = randomBytes(32).toString("base64url")
  const challenge = createHash("sha256").update(verifier).digest("base64url")
  const page = await send(
    "b",
    `${BASE}/oauth/authorize?${new URLSearchParams({
      client_id: client.client_id,
      code_challenge: challenge,
      code_challenge_method: "S256",
      redirect_uri: CALLBACK,
      response_type: "code",
      state: "client-state",
    })}`,
  )
  expect(page.status).toBe(200)
  const html = await page.text()
  const action = new URL(/<form[^>]*action="([^"]+)"/.exec(html)?.[1] ?? "about:blank")
  const transaction = /name="transaction_id" value="([^"]+)"/.exec(html)?.[1] ?? ""

  const consent = await send(
    "a",
    `${BASE}${action.pathname}${action.search}`,
    form({ action: "approve", transaction_id: transaction }),
  )
  expect(consent.status).toBe(302)
  const state = locationOf(consent).searchParams.get("state") ?? ""

  const callback = await send("b", `${BASE}/oauth/callback?code=provider-code&state=${state}`)
  expect(callback.status).toBe(302)
  const code = locationOf(callback).searchParams.get("code") ?? ""

  const basic = `Basic ${Buffer.from(`${client.client_id}:${client.client_secret}`).toString("base64")}`
  const tokenRequest = (fields: Record<string, string>): RequestInit => {
    const init = form(fields)
    return { ...init, headers: { ...(init.headers as Record<string, string>), authorization: basic } }
  }
  const issued = await send(
    "a",
    `${BASE}/oauth/token`,
    tokenRequest({ code, code_verifier: verifier, grant_type: "authorization_code" }),
  )
  expect(issued.status).toBe(200)
  return { code, first: (await issued.json()) as Tokens, tokenRequest, verifier }
}

describe("somamcp/oauth on the Durable Object store", () => {
  it("signs in on one Worker and finishes, calls and refreshes on the other", async () => {
    const { code, first, tokenRequest, verifier } = await signIn()

    // The same code again, on the other Worker: already taken.
    const replayed = await send(
      "b",
      `${BASE}/oauth/token`,
      tokenRequest({ code, code_verifier: verifier, grant_type: "authorization_code" }),
    )
    expect(replayed.status).toBe(400)

    const whoami = async (name: Name, token: string): Promise<string> => {
      const mcp = await connectModern(
        withHeader(fetchable(name), "authorization", `Bearer ${token}`),
        new URL(`${BASE}/mcp`),
      )
      const result = (await mcp.callTool({ arguments: {}, name: "whoami" })) as { content: Array<{ text?: string }> }
      return result.content[0]?.text ?? ""
    }
    expect(await whoami("b", first.access_token)).toBe("upstream: upstream-1")

    const refreshed = await send(
      "b",
      `${BASE}/oauth/token`,
      tokenRequest({ grant_type: "refresh_token", refresh_token: first.refresh_token }),
    )
    expect(refreshed.status).toBe(200)
    const second = (await refreshed.json()) as { access_token: string }
    expect(await whoami("a", second.access_token)).toBe("upstream: upstream-2")
  })

  it("gives a client that hung up during a refresh the same answer when it retries", async () => {
    const { first, tokenRequest } = await signIn()
    const refresh = tokenRequest({ grant_type: "refresh_token", refresh_token: first.refresh_token })
    await op({ op: "refreshDelay", value: 1000 })
    // A raw socket, so the client can drop the connection while the provider is still answering.
    const url = await mf.ready
    await new Promise<void>((done) => {
      const req = httpRequest(new URL("/oauth/token", url), {
        headers: { ...(refresh.headers as Record<string, string>), host: "mcp.test" },
        method: "POST",
      })
      req.on("error", () => {})
      req.end(refresh.body as string)
      setTimeout(() => {
        req.destroy()
        done()
      }, 300)
    })
    // workerd finishes the refresh after the hang-up; the client only ever saw the old token.
    await new Promise((done) => setTimeout(done, 1500))
    await op({ op: "refreshDelay", value: 0 })

    const retried = await send("b", `${BASE}/oauth/token`, refresh)
    expect(retried.status).toBe(200)
    const second = (await retried.json()) as Tokens
    const again = await send("a", `${BASE}/oauth/token`, refresh)
    expect(await again.json()).toEqual(second)
    const next = await send(
      "b",
      `${BASE}/oauth/token`,
      tokenRequest({ grant_type: "refresh_token", refresh_token: second.refresh_token }),
    )
    expect(next.status).toBe(200)
  }, 30_000)
})
