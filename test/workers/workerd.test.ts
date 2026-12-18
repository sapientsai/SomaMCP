// The main entry inside workerd, Cloudflare's Workers runtime, with no
// nodejs_compat flag: a Node API or global anywhere on the request path fails here
// at load or at call time, which the Node test suite cannot see.
//
// @cloudflare/vitest-pool-workers would run tests inside workerd, but it supports
// vitest 4 only, so this bundles a Worker and drives it from Node through Miniflare.
import type { Miniflare } from "miniflare"
import { afterAll, beforeAll, describe, expect, it } from "vitest"

import {
  connectLegacy,
  connectModern,
  type Fetchable,
  MCP_URL,
  rawRequest,
  withHeader,
} from "../backend/sdk-clients.js"
import { bundleWorker, startWorkerd, workerFetchable } from "./harness.js"

type CallResult = {
  content: Array<{ data?: string; mimeType?: string; text?: string; type: string }>
  isError?: boolean
}

let script = ""
let mf: Miniflare

const worker: Fetchable = { fetch: (request) => workerFetchable(mf).fetch(request) }
const authed = withHeader(worker, "x-api-key", "k")

beforeAll(async () => {
  script = await bundleWorker("./worker.ts")
  mf = await startWorkerd(script)
}, 120_000)

afterAll(async () => {
  await mf?.dispose()
})

describe("main entry in workerd (no nodejs_compat)", () => {
  it("bundles with no Node built-ins", () => {
    expect(script.length).toBeGreaterThan(0)
    expect(script).not.toMatch(/from\s*["']node:/)
  })

  it("serves /health", async () => {
    const res = await worker.fetch(new Request("http://w/health"))
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ name: "worker", status: "running" })
  })

  it("rejects MCP calls without the key", async () => {
    expect((await worker.fetch(rawRequest("server/discover", {}, { modern: true }))).status).toBe(401)
  })

  it.each(["server/discover", "tools/list"])("answers a raw enveloped 2026-07-28 %s with 200", async (method) => {
    expect((await authed.fetch(rawRequest(method, {}, { modern: true }))).status).toBe(200)
  })

  it.each(["2025-11-25", "2025-06-18", "2025-03-26"])(
    "answers a raw %s initialize with 200",
    async (protocolVersion) => {
      const res = await authed.fetch(
        rawRequest("initialize", { capabilities: {}, clientInfo: { name: "raw", version: "1" }, protocolVersion }),
      )
      expect(res.status).toBe(200)
    },
  )

  it("answers a call to a tool whose requiredScopes the session lacks with a 403", async () => {
    const res = await authed.fetch(rawRequest("tools/call", { arguments: {}, name: "send-mail" }, { modern: true }))
    expect(res.status).toBe(403)
    expect(res.headers.get("www-authenticate")).toBe('Bearer error="insufficient_scope", scope="Mail.Send"')
  })

  it.each([
    ["2026-07-28", connectModern],
    ["2025", connectLegacy],
  ] as const)("gives a %s client the session's own instructions", async (_era, connect) => {
    const client = await connect(authed, MCP_URL)
    expect(client.getInstructions()).toBe("Instructions for u.")
    await client.close()
  })

  describe("2026-07-28 client", () => {
    it("lists and calls tools, with the session from authenticate", async () => {
      const client = await connectModern(authed, MCP_URL)
      expect((await client.listTools()).tools.map((t) => t.name)).toEqual(
        expect.arrayContaining(["echo", "pixel", "fail", "whoami", "info"]),
      )
      const echo = (await client.callTool({ arguments: { text: "hi" }, name: "echo" })) as CallResult
      expect(echo.content[0]?.text).toBe("echo: hi")
      const whoami = (await client.callTool({ arguments: {}, name: "whoami" })) as CallResult
      expect(whoami.content[0]?.text).toBe("user: u")
    })

    it("encodes image content without Buffer", async () => {
      const client = await connectModern(authed, MCP_URL)
      const pixel = (await client.callTool({ arguments: {}, name: "pixel" })) as CallResult
      expect(pixel.content[1]).toEqual({ data: "AQID", mimeType: "image/png", type: "image" })
    })

    it("turns a UserError into an isError result", async () => {
      const client = await connectModern(authed, MCP_URL)
      const fail = (await client.callTool({ arguments: {}, name: "fail" })) as CallResult
      expect(fail.isError).toBe(true)
      expect(JSON.stringify(fail.content)).toContain("nope")
    })

    it("hands a tool the client's trace context from _meta", async () => {
      const client = await connectModern(authed, MCP_URL)
      const traceparent = "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01"
      const result = (await client.callTool({ _meta: { traceparent }, arguments: {}, name: "trace" })) as CallResult
      expect(JSON.parse(result.content[0]?.text ?? "null")).toEqual({ traceparent })
    })

    it("reads a resource", async () => {
      const client = await connectModern(authed, MCP_URL)
      const read = await client.readResource({ uri: "memo://a" })
      expect(read.contents[0]).toMatchObject({ text: "hello from workerd", uri: "memo://a" })
    })

    it("serves an MCP App page: the tool's link, the listing's _meta and the HTML", async () => {
      const client = await connectModern(authed, MCP_URL)
      const ui = { csp: { resourceDomains: ["https://unpkg.com"] }, prefersBorder: true }
      const tool = (await client.listTools()).tools.find((t) => t.name === "show-board")
      expect(tool?._meta).toEqual({ "ui/resourceUri": "ui://worker/board", ui: { resourceUri: "ui://worker/board" } })
      const listed = (await client.listResources()).resources.find((r) => r.uri === "ui://worker/board")
      expect(listed).toMatchObject({ _meta: { ui }, mimeType: "text/html;profile=mcp-app" })
      const read = await client.readResource({ uri: "ui://worker/board" })
      expect(read.contents).toEqual([
        {
          _meta: { ui },
          mimeType: "text/html;profile=mcp-app",
          text: "<!doctype html><p>board for u</p>",
          uri: "ui://worker/board",
        },
      ])
    })

    it("opens a page link from a tool, and the page cookie doesn't reach /mcp", async () => {
      const client = await connectModern(authed, MCP_URL)
      const made = (await client.callTool({ arguments: {}, name: "open-pages" })) as CallResult
      const link = new URL(made.content[0]?.text ?? "")
      expect(link.pathname).toBe("/pages/_open")
      expect((await worker.fetch(new Request(link))).status).toBe(200)
      // Redirects left for the test to read: following the 303 would drop the cookie it sets.
      const open = () =>
        mf.dispatchFetch("http://w/pages/_open", {
          body: new URLSearchParams({ t: link.searchParams.get("t") ?? "" }).toString(),
          headers: { "content-type": "application/x-www-form-urlencoded", origin: "http://w" },
          method: "POST",
          redirect: "manual",
        } as never)
      const opened = await open()
      expect(opened.status).toBe(303)
      expect(opened.headers.get("location")).toBe("/pages")
      expect((await open()).status).toBe(410)
      const cookie = (opened.headers.get("set-cookie") ?? "").split(";")[0] ?? ""
      const page = await worker.fetch(new Request("http://w/pages", { headers: { cookie } }))
      expect(await page.json()).toEqual({ user: "u" })
      expect((await worker.fetch(new Request("http://w/pages"))).status).toBe(401)
      expect((await worker.fetch(rawRequest("tools/list", {}, { headers: { cookie }, modern: true }))).status).toBe(401)
    })

    it("reports the edge runtime from the info tool", async () => {
      const client = await connectModern(authed, MCP_URL)
      const info = (await client.callTool({ arguments: {}, name: "info" })) as CallResult
      expect(JSON.parse(info.content[0]?.text ?? "{}")).toMatchObject({ runtime: { runtime: "edge" } })
    })
  })

  describe("2025 client", () => {
    it("lists and calls tools", async () => {
      const client = await connectLegacy(authed, MCP_URL)
      expect((await client.listTools()).tools.map((t) => t.name)).toContain("echo")
      const echo = (await client.callTool({ arguments: { text: "old" }, name: "echo" })) as CallResult
      expect(echo.content[0]?.text).toBe("echo: old")
    })
  })
})
