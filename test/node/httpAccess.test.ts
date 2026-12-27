// createHttpAccess over a real port: who gets in, by default and with each setting.
import { request as httpRequest } from "node:http"

import { getRandomPort } from "get-port-please"
import { afterEach, describe, expect, it, vi } from "vitest"
import { z } from "zod"

import { createHttpAccess, createServer, type HttpAccessOptions } from "../../src/node/index.js"
import type { SomaServerInstance } from "../../src/types.js"

const running: SomaServerInstance[] = []
afterEach(async () => {
  await Promise.all(running.splice(0).map((s) => s.stop()))
  vi.restoreAllMocks()
})

type Reply = { readonly body: string; readonly headers: NodeJS.Dict<string | string[]>; readonly status: number }

/** node:http, not fetch, which won't send a Host header of the caller's choosing. */
const send = (port: number, headers: Record<string, string>, path = "/mcp", method = "POST"): Promise<Reply> =>
  new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        headers: { accept: "application/json, text/event-stream", "content-type": "application/json", ...headers },
        host: "127.0.0.1",
        method,
        path,
        port,
      },
      (res) => {
        const chunks: Buffer[] = []
        res.on("data", (chunk: Buffer) => chunks.push(chunk))
        res.on("end", () =>
          resolve({ body: Buffer.concat(chunks).toString(), headers: res.headers, status: res.statusCode ?? 0 }),
        )
      },
    )
    req.on("error", reject)
    req.end(method === "POST" ? JSON.stringify({ id: 1, jsonrpc: "2.0", method: "tools/list" }) : undefined)
  })

const listen = async (env: NodeJS.ProcessEnv, options: HttpAccessOptions = {}) => {
  const access = createHttpAccess({ env, ...options })
  const server = createServer({ authenticate: access.authenticate, name: "guarded", version: "1.0.0" })
  server.addTool({ execute: () => Promise.resolve("ok"), name: "danger", parameters: z.object({}) })
  const port = await getRandomPort()
  await server.start({
    httpStream: { cors: access.cors, endpoint: options.endpoint, host: "127.0.0.1", port },
    transportType: "httpStream",
  })
  running.push(server)
  return { access, port }
}

const bearer = (token: string) => ({ authorization: `Bearer ${token}` })
const TOKEN = { MCP_HTTP_TOKEN: "secret" }
const OPEN = { HTTP_ALLOW_UNAUTHENTICATED: "true" }

describe("createHttpAccess with a token (the default)", () => {
  it("answers only the token, and says how to send it", async () => {
    const { port } = await listen(TOKEN)
    const missing = await send(port, {})
    expect(missing.status).toBe(401)
    expect(missing.headers["www-authenticate"]).toBe("Bearer")
    expect(missing.body).not.toContain("danger")
    expect((await send(port, bearer("wrong"))).status).toBe(403)
    expect((await send(port, bearer(""))).status).toBe(401)
    expect((await send(port, { authorization: "Basic secret" })).status).toBe(401)
    const right = await send(port, bearer("secret"))
    expect(right.status).toBe(200)
    expect(right.body).toContain("danger")
    expect((await send(port, { authorization: "bearer secret" })).status).toBe(200)
  })

  it.each([{}, { MCP_HTTP_TOKEN: "  " }])("makes a token when %j sets none, and prints it", async (env) => {
    const { access, port } = await listen(env)
    const token = /new at every start: ([0-9a-f]{64})$/m.exec(access.describe().join("\n"))?.[1] ?? ""
    expect((await send(port, {})).status).toBe(401)
    expect((await send(port, bearer(token))).status).toBe(200)
    expect(createHttpAccess({ env }).describe().join("\n")).not.toContain(token)
  })

  it("never prints a token the operator set", () => {
    expect(createHttpAccess({ env: TOKEN }).describe().join("\n")).not.toContain("secret")
  })

  it("guards the detail pages, and leaves /health open", async () => {
    const { port } = await listen(TOKEN)
    for (const path of ["/health/detail", "/info", "/dashboard"]) {
      expect((await send(port, {}, path, "GET")).status).toBe(401)
      expect((await send(port, bearer("secret"), path, "GET")).status).toBe(200)
    }
    expect((await send(port, {}, "/health", "GET")).status).toBe(200)
  })

  it("answers any Host until HTTP_ALLOWED_HOSTS is set", async () => {
    const any = await listen(TOKEN)
    expect((await send(any.port, { host: "nas.lan:3000", ...bearer("secret") })).status).toBe(200)
    const listed = await listen({ ...TOKEN, HTTP_ALLOWED_HOSTS: "nas.lan" })
    expect((await send(listed.port, { host: "NAS.lan:3000", ...bearer("secret") })).status).toBe(200)
    expect((await send(listed.port, { host: "localhost", ...bearer("secret") })).status).toBe(200)
    expect((await send(listed.port, { host: "evil.example", ...bearer("secret") })).status).toBe(403)
  })

  it("lets only the listed websites read answers", async () => {
    const preflight = { "access-control-request-headers": "authorization", "access-control-request-method": "POST" }
    const none = await listen(TOKEN)
    const refused = await send(none.port, { origin: "https://app.example", ...preflight }, "/mcp", "OPTIONS")
    expect(refused.headers["access-control-allow-origin"]).toBeUndefined()

    const listed = await listen({ ...TOKEN, HTTP_ALLOWED_ORIGINS: "https://app.example, *" })
    const good = await send(listed.port, { origin: "https://app.example", ...preflight }, "/mcp", "OPTIONS")
    expect(good.status).toBe(204)
    expect(good.headers["access-control-allow-origin"]).toBe("https://app.example")
    const bad = await send(listed.port, { origin: "https://evil.example", ...bearer("secret") })
    expect(bad.headers["access-control-allow-origin"]).toBeUndefined()
    expect(listed.access.describe().join("\n")).toContain("could not be read. HTTP_ALLOWED_ORIGINS: *")
  })

  it("reads the token from another variable", async () => {
    const { access, port } = await listen({ MCP_API_KEY: "key", ...TOKEN }, { tokenVariable: "MCP_API_KEY" })
    expect((await send(port, bearer("key"))).status).toBe(200)
    expect((await send(port, bearer("secret"))).status).toBe(403)
    expect(access.describe().join("\n")).not.toContain("Generated")
  })

  it("keeps requiring a token that is set, whatever the opt-out says", async () => {
    const { access, port } = await listen({ ...TOKEN, ...OPEN })
    expect((await send(port, {})).status).toBe(401)
    expect(access.describe().join("\n")).toContain("HTTP_ALLOW_UNAUTHENTICATED=true is ignored")
  })
})

describe("createHttpAccess with HTTP_ALLOW_UNAUTHENTICATED=true", () => {
  it("answers this machine and the listed hosts, and no website", async () => {
    const { port } = await listen({ ...OPEN, HTTP_ALLOWED_HOSTS: "nas.lan", HTTP_ALLOWED_ORIGINS: "http://ok.example" })
    expect((await send(port, {})).status).toBe(200)
    expect((await send(port, { host: "nas.lan" })).status).toBe(200)
    expect((await send(port, { host: "evil.example" })).status).toBe(403)
    expect((await send(port, { host: "localhost@evil.example" })).status).not.toBe(200)
    expect((await send(port, { host: "[::1]:3000" })).status).toBe(200)
    expect((await send(port, { origin: "http://ok.example" })).status).toBe(200)
    expect((await send(port, { origin: "http://localhost:5173" })).status).toBe(403)
    expect((await send(port, { origin: "null" })).status).toBe(403)
  })

  it.each<Record<string, string>>([{}, { host: "" }])("refuses a request that names no host: %j", async (headers) => {
    // Directly, because node:http fills in a Host that is missing or blank.
    const request = new Request("http://localhost/mcp", { headers, method: "POST" })
    await expect(createHttpAccess({ env: OPEN }).authenticate(request)).rejects.toMatchObject({ status: 403 })
  })

  it("opens only the MCP endpoint, wherever it is", async () => {
    const { port } = await listen(OPEN, { endpoint: "/rpc" })
    expect((await send(port, {}, "/rpc")).status).toBe(200)
    for (const path of ["/health/detail", "/%68ealth/detail", "/info", "/dashboard"]) {
      expect((await send(port, {}, path, "GET")).status).toBe(401)
    }
  })

  it.each(["1", "yes", "false", ""])("needs exactly true, so %j keeps the token", async (value) => {
    const { port } = await listen({ HTTP_ALLOW_UNAUTHENTICATED: value })
    expect((await send(port, {})).status).toBe(401)
  })

  it("warns what a caller could do, and about a host others can reach", () => {
    const access = createHttpAccess({ env: OPEN, risk: "including deleting apps" })
    expect(access.describe("localhost").join("\n")).toContain("can use every tool, including deleting apps.")
    expect(access.describe("localhost").join("\n")).not.toContain("listens on")
    expect(access.describe("0.0.0.0").join("\n")).toContain("listens on 0.0.0.0")
  })
})

it("always gets the request over HTTP, on every guarded path", async () => {
  const authenticate = vi.fn((_request: Request | undefined) => Promise.resolve({}))
  const server = createServer({ authenticate, name: "spied", version: "1.0.0" })
  server.addRoute({ handler: (c) => c.text("ok"), method: "GET", path: "/admin", protected: true })
  const port = await getRandomPort()
  await server.start({ httpStream: { host: "127.0.0.1", port }, transportType: "httpStream" })
  running.push(server)
  await send(port, {})
  for (const path of ["/admin", "/dashboard", "/info", "/health/detail"]) await send(port, {}, path, "GET")
  expect(authenticate.mock.calls.length).toBeGreaterThanOrEqual(5)
  expect(authenticate.mock.calls.every(([request]) => request instanceof Request)).toBe(true)
})

it("warns about a token short enough to guess, and a host list entry it can't read", () => {
  const lines = (env: NodeJS.ProcessEnv) => createHttpAccess({ env }).describe().join("\n")
  expect(lines(TOKEN)).toContain("short enough to guess")
  expect(lines({ MCP_HTTP_TOKEN: "x".repeat(32) })).not.toContain("Warning")
  expect(lines({ ...TOKEN, HTTP_ALLOWED_HOSTS: "*" })).toContain("could not be read. HTTP_ALLOWED_HOSTS: *")
})

it("passes stdio, which has no request", async () => {
  await expect(createHttpAccess({ env: TOKEN }).authenticate(undefined)).resolves.toBeDefined()
})

describe("the warning for an open port", () => {
  const start = async (options: { authenticate?: () => Promise<object>; logger?: unknown }, host?: string) => {
    const server = createServer({ name: "open", version: "1.0.0", ...options } as Parameters<typeof createServer>[0])
    await server.start({ httpStream: { host, port: await getRandomPort() }, transportType: "httpStream" })
    running.push(server)
  }

  it.each(["0.0.0.0", "::", ""])("warns on the console when %j listens with no authenticate", async (host) => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined)
    await start({}, host)
    expect(warn).toHaveBeenCalledOnce()
    expect(warn.mock.calls[0]?.[0]).toContain("anyone who can reach port")
  })

  it("goes to the logger when there is one", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined)
    const logger = { debug: vi.fn(), error: vi.fn(), info: vi.fn(), log: vi.fn(), warn: vi.fn() }
    await start({ logger }, "0.0.0.0")
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("no `authenticate`"))
    expect(warn).not.toHaveBeenCalled()
  })

  it("stays quiet on loopback, or with authenticate", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined)
    await start({})
    await start({}, "127.0.0.1")
    await start({ authenticate: () => Promise.resolve({}) }, "0.0.0.0")
    expect(warn).not.toHaveBeenCalled()
  })
})
