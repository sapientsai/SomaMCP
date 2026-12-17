// An MCP server that trusts a separate sign-in server (`createResourceServerProvider`), over HTTP.
import { describe, expect, it, vi } from "vitest"
import { z } from "zod"

import { createResourceServerProvider, createServer } from "../../../src/node/index.js"
import type { ResourceServerConfig } from "../../../src/oauth/resourceServer.js"
import { UserError } from "../../../src/types/core.js"
import { quiet } from "./harness.js"

const BASE = "https://notes.test"
const AUTH = "https://auth.test"
const MCP = `${BASE}/mcp`

type Session = { scopes: ReadonlyArray<string>; sub: string }

const jwt = (claims: Record<string, unknown>) =>
  [{ alg: "HS256" }, claims].map((part) => Buffer.from(JSON.stringify(part)).toString("base64url")).join(".") + ".sig"

const setup = (overrides: Partial<ResourceServerConfig<Session>> = {}) => {
  const verify = vi.fn(async (token: string, _resource: string): Promise<Session | undefined> =>
    Promise.resolve(token.endsWith("bad") ? undefined : { scopes: ["notes.read"], sub: "avery" }),
  )
  const auth = createResourceServerProvider<Session>({
    authorizationServer: AUTH,
    baseUrl: BASE,
    logger: quiet,
    scopes: ["notes.read", "notes.write"],
    verify,
    ...overrides,
  })
  const server = createServer<Session>({ auth, enableDashboard: false, name: "notes", version: "1.0.0" })
  server.addTool({
    execute: (_args, { session }) => Promise.resolve(`hello ${session?.sub ?? "nobody"}`),
    name: "whoami",
    parameters: z.object({}),
  })
  server.addTool({
    execute: () => Promise.resolve("written"),
    name: "write",
    parameters: z.object({}),
    requiredScopes: ["notes.write"],
  })
  const get = (path: string, init?: RequestInit) => server.fetch(new Request(`${BASE}${path}`, init))
  const call = (token?: string, name = "whoami") =>
    get("/mcp", {
      body: JSON.stringify({ id: 7, jsonrpc: "2.0", method: "tools/call", params: { arguments: {}, name } }),
      headers: {
        accept: "application/json, text/event-stream",
        "content-type": "application/json",
        "mcp-protocol-version": "2025-11-25",
        ...(token === undefined ? {} : { authorization: `Bearer ${token}` }),
      },
      method: "POST",
    })
  return { call, get, server, verify }
}

describe("what it tells a client to do", () => {
  it("names the sign-in server in its metadata, bare and under the MCP path, and serves no OAuth of its own", async () => {
    const { get } = setup()
    const metadata = {
      authorization_servers: [AUTH],
      resource: MCP,
      scopes_supported: ["notes.read", "notes.write"],
    }
    expect(await (await get("/.well-known/oauth-protected-resource")).json()).toEqual(metadata)
    expect(await (await get("/.well-known/oauth-protected-resource/mcp")).json()).toEqual(metadata)
    expect((await get("/.well-known/oauth-protected-resource/other")).status).toBe(404)
    expect((await get("/.well-known/oauth-authorization-server")).status).toBe(404)
    expect((await get("/oauth/authorize")).status).toBe(404)
  })

  it("leaves scopes out of the metadata when there are none to name", async () => {
    const { get } = setup({ scopes: undefined })
    expect(await (await get("/.well-known/oauth-protected-resource")).json()).toEqual({
      authorization_servers: [AUTH],
      resource: MCP,
    })
  })

  it.each(["GET", "HEAD", "POST"])(
    "answers %s without a token with a 401 that points at the metadata",
    async (method) => {
      const { get, verify } = setup()
      const res = await get("/mcp", { method })
      expect(res.status).toBe(401)
      expect(res.headers.get("www-authenticate")).toContain(
        `resource_metadata="${BASE}/.well-known/oauth-protected-resource/mcp"`,
      )
      expect(verify).not.toHaveBeenCalled()
    },
  )

  it("asks for a tool's missing scope with a 403 that points at the metadata", async () => {
    const { call } = setup()
    const res = await call("opaque", "write")
    expect(res.status).toBe(403)
    expect(res.headers.get("www-authenticate")).toContain('scope="notes.read notes.write"')
    expect(res.headers.get("www-authenticate")).toContain(`${BASE}/.well-known/oauth-protected-resource/mcp`)
  })

  it("logs a tool's scope missing from the scopes it names, and nothing when it names none", async () => {
    const error = vi.fn()
    await setup({ logger: { error }, scopes: ["notes.read"] }).call("opaque", "write")
    expect(error).toHaveBeenCalledWith(expect.stringContaining("notes.write"))
    error.mockClear()
    expect((await setup({ logger: { error }, scopes: undefined }).call("opaque", "write")).status).toBe(403)
    expect(error).not.toHaveBeenCalled()
  })
})

describe("checking a token", () => {
  it("asks verify about this server, and gives tools the session it returns", async () => {
    const { call, verify } = setup()
    const res = await call("opaque")
    expect(res.status).toBe(200)
    expect(await res.text()).toContain("hello avery")
    expect(verify.mock.calls).toEqual([["opaque", MCP]])
  })

  it("asks again on every request, so the sign-in server can end a session at once", async () => {
    const { call, verify } = setup()
    expect((await call("opaque")).status).toBe(200)
    verify.mockResolvedValue(undefined)
    const ended = await call("opaque")
    expect(ended.status).toBe(401)
    expect(ended.headers.get("www-authenticate")).toContain('error="invalid_token"')
  })

  it.each([
    ["another server", { aud: "https://calendar.test/mcp" }],
    ["the sign-in server itself", { aud: AUTH }],
    ["several others", { aud: ["https://calendar.test/mcp", AUTH] }],
    ["something that isn't a URL", { aud: "notes" }],
    ["nothing readable", { aud: 7 }],
  ])("refuses a JWT for %s without asking, even if verify would let it in", async (_what, claims) => {
    const { call, verify } = setup()
    expect((await call(jwt(claims))).status).toBe(401)
    expect(verify).not.toHaveBeenCalled()
  })

  it.each([
    ["its URL", { aud: MCP }],
    ["its URL in another spelling", { aud: "https://NOTES.test:443/mcp/" }],
    ["its URL among others", { aud: ["https://calendar.test/mcp", MCP] }],
    ["no audience, which is verify's to judge", { sub: "avery" }],
  ])("asks about a JWT that names %s", async (_what, claims) => {
    const { call, verify } = setup()
    expect((await call(jwt(claims))).status).toBe(200)
    expect(verify).toHaveBeenCalledWith(jwt(claims), MCP)
  })

  it.each([undefined, null, false, 0, ""])("takes %j from verify as no session", async (answer) => {
    const res = await setup({ verify: () => answer as unknown as undefined }).call("opaque")
    expect(res.status).toBe(401)
  })

  it.each([
    ["true", true],
    ["a string", "avery"],
    ["a number", 1],
    ["no rows", []],
    ["rows", [{ sub: "avery" }]],
    ["an unread Response", new Response("no", { status: 401 })],
  ])("refuses %s from verify, which is neither a session nor a no", async (_what, answer) => {
    const error = vi.fn()
    const res = await setup({ logger: { error }, verify: () => answer as unknown as Session }).call("opaque")
    expect(res.status).toBe(503)
    expect(String(error.mock.calls[0]?.[1])).toContain("must return a session object")
  })

  it("follows the MCP endpoint when start() moves it", async () => {
    const { server, verify } = setup()
    await server.start({ httpStream: { endpoint: "/v2/mcp", host: "127.0.0.1", port: 0 }, transportType: "httpStream" })
    try {
      const res = await server.fetch(
        new Request(`${BASE}/v2/mcp`, { headers: { authorization: "Bearer opaque-bad" }, method: "POST" }),
      )
      expect(res.headers.get("www-authenticate")).toContain("/.well-known/oauth-protected-resource/v2/mcp")
      expect(verify).toHaveBeenCalledWith("opaque-bad", `${BASE}/v2/mcp`)
      const metadata = await server.fetch(new Request(`${BASE}/.well-known/oauth-protected-resource/v2/mcp`))
      expect(await metadata.json()).toMatchObject({ resource: `${BASE}/v2/mcp` })
    } finally {
      await server.stop()
    }
  })
})

describe("when verify fails", () => {
  it.each([
    ["rejects", () => Promise.reject(new Error("auth.internal is down"))],
    [
      "throws",
      () => {
        throw new Error("auth.internal is down")
      },
    ],
  ])(
    "answers 503 and not 401 when it %s, so the client keeps a good token, and only the log says why",
    async (_how, verify) => {
      const error = vi.fn()
      const { call } = setup({ logger: { error }, verify })
      const res = await call("opaque")
      expect(res.status).toBe(503)
      expect(res.headers.has("www-authenticate")).toBe(false)
      expect(await res.json()).toEqual({
        error: { code: -32000, message: "The sign-in server could not be asked. Try again." },
        id: null,
        jsonrpc: "2.0",
      })
      expect(error).toHaveBeenCalledWith(expect.stringContaining("verify failed"), expect.any(Error))
    },
  )

  // What a timeout made with `setTimeout(reject, ms)` rejects with.
  it.each([undefined, null])("answers 503 and logs when it rejects with %j", async (reason) => {
    const error = vi.fn()
    // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors -- the case under test
    const res = await setup({ logger: { error }, verify: () => Promise.reject(reason) }).call("opaque")
    expect(res.status).toBe(503)
    expect(error).toHaveBeenCalledWith(expect.stringContaining("verify failed"), reason)
  })

  it("answers 503 on a protected route too", async () => {
    const { get, server } = setup({ verify: () => Promise.reject(new Error("auth.internal is down")) })
    server.addRoute({ handler: () => new Response("secret"), method: "GET", path: "/private", protected: true })
    expect((await get("/private", { headers: { authorization: "Bearer opaque" } })).status).toBe(503)
    expect((await get("/private")).status).toBe(401)
  })

  it("sends a UserError's message whole in the body, and what a header can carry of it in the header", async () => {
    const message = 'Your account is “paused”…\nAsk "ops\\admin".'
    const res = await setup({ verify: () => Promise.reject(new UserError(message)) }).call("t")
    expect(res.status).toBe(401)
    expect(res.headers.get("www-authenticate")).toContain(
      'error_description="Your account is ?paused???Ask \\"ops\\\\admin\\"."',
    )
    expect(await res.json()).toMatchObject({ error: { message } })
  })

  it("passes on a UserError's message as a 401, and a Response as it is", async () => {
    const told = await setup({ verify: () => Promise.reject(new UserError("Your account is suspended.")) }).call("t")
    expect(told.status).toBe(401)
    expect(await told.json()).toMatchObject({ error: { message: "Your account is suspended." }, id: 7 })
    const given = await setup({
      // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors -- the convention under test
      verify: () => Promise.reject(new Response("slow down", { status: 429 })),
    }).call("t")
    expect(given.status).toBe(429)
    expect(await given.text()).toBe("slow down")
  })
})

describe("a config it can't use", () => {
  it.each(["https://notes.test/mcp", "notes.test"])("refuses baseUrl %s", (baseUrl) => {
    expect(() => setup({ baseUrl })).toThrow(/baseUrl must be an origin/)
  })

  it.each(["auth.test", "", "ftp://auth.test", "https://auth.test?x=1", "https://auth.test#x"])(
    "refuses authorizationServer %s",
    (authorizationServer) => {
      expect(() => setup({ authorizationServer })).toThrow(/authorizationServer must be/)
    },
  )

  it("says so when it was never mounted", async () => {
    const auth = createResourceServerProvider({ authorizationServer: AUTH, baseUrl: BASE, verify: () => ({}) })
    await expect(auth.authenticate(new Request(MCP, { headers: { authorization: "Bearer t" } }))).rejects.toThrow(
      /createServer\(\{ auth \}\)/,
    )
  })
})
