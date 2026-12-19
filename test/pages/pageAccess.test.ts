import type { MiddlewareHandler } from "hono"
import { afterEach, describe, expect, it, vi } from "vitest"

import { createPageAccess, createServer, type PageAccess, type PageGuard } from "../../src/index.js"
import { createMemoryStore } from "../../src/oauth/stores/memory.js"
import type { AtomicTokenStore } from "../../src/oauth/stores/types.js"
import { connectLegacy, connectModern, MCP_URL, rawRequest, withHeader } from "../backend/sdk-clients.js"

const ORIGIN = MCP_URL.origin
type Viewer = { user: string }
type Session = { accessToken: string; user: string }

const BEARER = "Bearer good"

/** A server whose `/mcp` takes a bearer token, with the built-in dashboard and two routes behind page links. */
const setup = (store: AtomicTokenStore = createMemoryStore(), lifetimes: { link?: number; session?: number } = {}) => {
  const pages: PageAccess<Viewer> = createPageAccess<Viewer>({
    baseUrl: ORIGIN,
    linkLifetime: lifetimes.link,
    path: "/dashboard",
    sessionLifetime: lifetimes.session,
    store,
  })
  const server = createServer<Session>({
    authenticate: (request) =>
      request?.headers.get("authorization") === BEARER
        ? Promise.resolve({ accessToken: "provider-secret", user: "alice" })
        : Promise.reject(new Error("no token")),
    dashboardAccess: pages,
    enableIntrospection: false,
    name: "pages-server",
    version: "1.0.0",
  })
  server.addTool({
    execute: async (_args, context) => pages.link({ user: context.session?.user ?? "nobody" }),
    name: "open_dashboard",
  })
  server.addRoute({
    handler: (c) => c.json({ viewer: pages.viewer(c).orUndefined() ?? null }),
    method: "GET",
    path: "/dashboard/data",
    protected: pages,
  })
  server.addRoute({
    handler: (c) => c.json({ saved: true }),
    method: "POST",
    path: "/dashboard/save",
    protected: pages,
  })
  server.addRoute({
    handler: async (c) => {
      await pages.end(c)
      return c.text("signed out")
    },
    method: "POST",
    path: "/dashboard/sign-out",
    protected: pages,
  })
  return { pages, server, store }
}

type Server = ReturnType<typeof setup>["server"]

const tokenOf = (link: string): string => new URL(link).searchParams.get("t") ?? ""

/** `origin` null sends no Origin header. */
const openLink = (server: Server, link: string, origin: string | null = ORIGIN): Promise<Response> =>
  server.fetch(
    new Request(`${ORIGIN}/dashboard/_open`, {
      body: new URLSearchParams({ t: tokenOf(link) }),
      headers: origin === null ? {} : { origin },
      method: "POST",
    }),
  )

/** The `name=value` pair a `Set-Cookie` header sets. */
const cookiePair = (response: Response): string => (response.headers.get("set-cookie") ?? "").split(";")[0] ?? ""

const signIn = async (server: Server, pages: PageAccess<Viewer>): Promise<string> =>
  cookiePair(await openLink(server, await pages.link({ user: "alice" })))

const get = (server: Server, path: string, headers: Record<string, string> = {}): Promise<Response> =>
  server.fetch(new Request(`${ORIGIN}${path}`, { headers }))

afterEach(() => {
  vi.useRealTimers()
})

describe("a store that fails while a link is opened", () => {
  it("leaves the link good, and it still opens one session only", async () => {
    const inner = createMemoryStore()
    const save = vi.fn(inner.save)
    const { pages, server } = setup({ ...inner, save })
    const link = await pages.link({ user: "alice" })
    save.mockRejectedValueOnce(new Error("disk full"))
    expect((await openLink(server, link)).status).toBe(500)
    const opened = await Promise.all([openLink(server, link), openLink(server, link), openLink(server, link)])
    expect(opened.filter(({ status }) => status === 303)).toHaveLength(1)
    expect(opened.filter((response) => response.headers.has("set-cookie"))).toHaveLength(1)
  })

  it("leaves no session behind for an opener that came second", async () => {
    const inner = createMemoryStore()
    const sessions = new Set<string>()
    const { pages, server } = setup({
      ...inner,
      delete: (key) => {
        sessions.delete(key)
        return inner.delete(key)
      },
      save: (key, value, ttl) => {
        if (key.startsWith("page-session:")) sessions.add(key)
        return inner.save(key, value, ttl)
      },
    })
    const link = await pages.link({ user: "alice" })
    await Promise.all([openLink(server, link), openLink(server, link), openLink(server, link)])
    expect(sessions.size).toBe(1)
  })
})

describe("page links", () => {
  it("a tool call makes a link, and opening it leads to the dashboard", async () => {
    const { server } = setup()
    const client = await connectModern(withHeader(server, "authorization", BEARER))
    const result = await client.callTool({ arguments: {}, name: "open_dashboard" })
    const link = (result.content as ReadonlyArray<{ text: string }>)[0]?.text ?? ""
    expect(link).toMatch(new RegExp(`^${ORIGIN}/dashboard/_open\\?t=[A-Za-z0-9_-]{43}$`))

    const opened = await openLink(server, link)
    expect(opened.status).toBe(303)
    expect(opened.headers.get("location")).toBe("/dashboard")
    expect(opened.headers.get("referrer-policy")).toBe("no-referrer")

    const page = await get(server, "/dashboard", { cookie: cookiePair(opened) })
    expect(page.status).toBe(200)
    expect(await page.text()).toContain("pages-server")
    expect(page.headers.get("cache-control")).toBe("no-store")

    const data = await get(server, "/dashboard/data", { cookie: cookiePair(opened) })
    expect(await data.json()).toEqual({ viewer: { user: "alice" } })
  })

  it("sets an HttpOnly, SameSite=Lax cookie scoped to the path, Secure on https", async () => {
    const { pages, server } = setup()
    const header = (await openLink(server, await pages.link({ user: "alice" }))).headers.get("set-cookie") ?? ""
    expect(header).toMatch(/^somamcp-page-dashboard=[A-Za-z0-9_-]{43}; /)
    expect(header).toContain("; Max-Age=3600")
    expect(header).toContain("; Path=/dashboard")
    expect(header).toContain("; HttpOnly")
    expect(header).toContain("; SameSite=Lax")
    expect(header).not.toContain("Secure")

    const store = createMemoryStore()
    const secure = createPageAccess<Viewer>({ baseUrl: "https://mcp.example.com", path: "/board", store })
    const app = createServer({ enableIntrospection: false, name: "s", version: "1.0.0" })
    app.addRoute({ handler: (c) => c.text("ok"), method: "GET", path: "/board", protected: secure })
    const response = await app.fetch(
      new Request("https://mcp.example.com/board/_open", {
        body: new URLSearchParams({ t: tokenOf(await secure.link({ user: "a" })) }),
        headers: { origin: "https://mcp.example.com" },
        method: "POST",
      }),
    )
    expect(response.headers.get("set-cookie")).toMatch(/^__Secure-somamcp-page-board=.*; Secure$/)
  })

  it("the page cookie never authenticates /mcp, on either protocol revision", async () => {
    const { pages, server } = setup()
    const cookie = await signIn(server, pages)
    expect((await get(server, "/dashboard", { cookie })).status).toBe(200)

    for (const modern of [true, false]) {
      const response = await server.fetch(
        rawRequest(
          modern ? "tools/list" : "initialize",
          modern
            ? {}
            : { capabilities: {}, protocolVersion: "2025-06-18", clientInfo: { name: "x", version: "1.0.0" } },
          {
            headers: { cookie },
            modern,
          },
        ),
      )
      expect(response.status).toBe(401)
    }
    await expect(connectModern(withHeader(server, "cookie", cookie))).rejects.toThrow()
    await expect(connectLegacy(withHeader(server, "cookie", cookie))).rejects.toThrow()
  })

  it("a bearer token doesn't open a page behind page links", async () => {
    const { server } = setup()
    expect((await get(server, "/dashboard", { authorization: BEARER })).status).toBe(401)
    expect((await get(server, "/dashboard/data", { authorization: BEARER })).status).toBe(401)
  })

  it("GET and HEAD on a link show a button and leave the link usable", async () => {
    const { pages, server } = setup()
    const link = await pages.link({ user: "alice" })
    const shown = await server.fetch(new Request(link))
    expect(shown.status).toBe(200)
    const html = await shown.text()
    expect(html).toContain('<form method="post" action="/dashboard/_open">')
    expect(html).toContain(`value="${tokenOf(link)}"`)
    expect(html).not.toContain("<script")
    expect(shown.headers.get("content-security-policy")).toContain("form-action 'self'")
    expect((await server.fetch(new Request(link, { method: "HEAD" }))).status).toBe(200)
    expect((await server.fetch(new Request(link))).status).toBe(200)
    expect((await openLink(server, link)).status).toBe(303)
  })

  it("a link opens once", async () => {
    const { pages, server } = setup()
    const link = await pages.link({ user: "alice" })
    expect((await openLink(server, link)).status).toBe(303)
    expect((await openLink(server, link)).status).toBe(410)
    expect((await server.fetch(new Request(link))).status).toBe(410)
  })

  it("two opens of one link at once start one session", async () => {
    const { pages, server } = setup()
    const link = await pages.link({ user: "alice" })
    const statuses = (await Promise.all([openLink(server, link), openLink(server, link)])).map((r) => r.status)
    expect(statuses.sort()).toEqual([303, 410])
  })

  it("refuses an open posted from another site, or with no Origin, and the link survives", async () => {
    const { pages, server } = setup()
    const link = await pages.link({ user: "alice" })
    expect((await openLink(server, link, "https://evil.example")).status).toBe(403)
    expect((await openLink(server, link, null)).status).toBe(403)
    expect((await openLink(server, link, "null")).status).toBe(403)
    expect((await openLink(server, link)).status).toBe(303)
  })

  it("refuses a made-up or missing token", async () => {
    const { server } = setup()
    expect((await openLink(server, `${ORIGIN}/dashboard/_open?t=nope`)).status).toBe(410)
    expect((await get(server, "/dashboard/_open")).status).toBe(410)
    const empty = await server.fetch(
      new Request(`${ORIGIN}/dashboard/_open`, {
        body: new URLSearchParams(),
        headers: { origin: ORIGIN },
        method: "POST",
      }),
    )
    expect(empty.status).toBe(410)
  })

  it("opens with the headers Chrome sends from a page that hides its referrer, but not from a sandboxed frame", async () => {
    const { pages, server } = setup()
    const link = await pages.link({ user: "alice" })
    // The button page itself mustn't hide it: under no-referrer, Chrome posts the form with Origin: null.
    expect((await server.fetch(new Request(link))).headers.get("referrer-policy")).toBe("same-origin")
    const post = (site: string) =>
      server.fetch(
        new Request(`${ORIGIN}/dashboard/_open`, {
          body: new URLSearchParams({ t: tokenOf(link) }),
          headers: { origin: "null", "sec-fetch-site": site },
          method: "POST",
        }),
      )
    expect((await post("cross-site")).status).toBe(403)
    expect((await post("same-site")).status).toBe(403)
    expect((await post("same-origin")).status).toBe(303)
  })

  it("the link route answers other methods itself, and no guarded route gets them", async () => {
    const { pages, server } = setup()
    server.addRoute({
      handler: (c) => c.text("deleted"),
      method: ["DELETE", "PUT"],
      path: "/dashboard/:id",
      protected: pages,
    })
    for (const method of ["DELETE", "PUT"]) {
      const response = await server.fetch(new Request(`${ORIGIN}/dashboard/_open`, { method }))
      expect(response.status).toBe(405)
      expect(response.headers.get("allow")).toBe("GET, HEAD, POST")
    }
  })

  it.each([
    ["two paths on one server", ORIGIN, "/admin"],
    ["one path on two servers", "https://other.example", "/dashboard"],
  ] as const)("keeps guards that share a store apart: %s", async (_name, baseUrl, path) => {
    const store = createMemoryStore()
    const { pages, server } = setup(store)
    const other = createPageAccess<Viewer>({ baseUrl, path, store })
    const second = createServer({ enableDashboard: false, enableIntrospection: false, name: "s", version: "1.0.0" })
    second.addRoute({ handler: (c) => c.text("in"), method: "GET", path, protected: other })
    const openSecond = (link: string) =>
      second.fetch(
        new Request(`${baseUrl}${path}/_open`, {
          body: new URLSearchParams({ t: tokenOf(link) }),
          headers: { origin: baseUrl },
          method: "POST",
        }),
      )
    const visit = (cookie: string) => second.fetch(new Request(`${baseUrl}${path}`, { headers: { cookie } }))

    const own = cookiePair(await openSecond(await other.link({ user: "admin" })))
    expect((await visit(own)).status).toBe(200)

    expect((await openSecond(await pages.link({ user: "alice" }))).status).toBe(410)
    const value = (await signIn(server, pages)).split("=")[1] ?? ""
    expect((await visit(`${own.split("=")[0] ?? ""}=${value}`)).status).toBe(401)
  })

  it("guards an unprotected artifact under the path, though it's listed first", async () => {
    const pages = createPageAccess<Viewer>({ baseUrl: ORIGIN, path: "/dashboard", store: createMemoryStore() })
    const server = createServer({
      artifacts: [{ content: "x", contentType: "text/plain", path: "/dashboard/notes", type: "static" }],
      dashboardAccess: pages,
      enableIntrospection: false,
      name: "s",
      version: "1.0.0",
    })
    expect((await server.fetch(new Request(`${ORIGIN}/dashboard/notes`))).status).toBe(401)
  })

  it("throws when a route under the path was added before the guard", () => {
    const pages = createPageAccess<Viewer>({ baseUrl: ORIGIN, path: "/board", store: createMemoryStore() })
    const server = createServer({ enableIntrospection: false, name: "s", version: "1.0.0" })
    server.addRoute({ handler: (c) => c.text("x"), method: "GET", path: "/board/open" })
    expect(() =>
      server.addRoute({ handler: (c) => c.text("x"), method: "GET", path: "/board", protected: pages }),
    ).toThrow(/"\/board\/open" was added before/)
  })

  it.each([
    ["/board", "/board/admin"],
    ["/board/admin", "/board"],
    ["/board", "/board"],
  ] as const)("refuses overlapping page accesses: %s, then %s", (first, second) => {
    const access = (path: `/${string}`) =>
      createPageAccess<Viewer>({ baseUrl: ORIGIN, path, store: createMemoryStore() })
    const server = createServer({ enableIntrospection: false, name: "s", version: "1.0.0" })
    const add = (path: `/${string}`) =>
      server.addRoute({ handler: (c) => c.text("x"), method: "GET", path, protected: access(path) })
    add(first)
    expect(() => add(second)).toThrow(`page access for ${second} overlaps the one for ${first}`)
  })

  it("takes page accesses side by side on one server, and one on two servers", async () => {
    const access = (path: `/${string}`) =>
      createPageAccess<Viewer>({ baseUrl: ORIGIN, path, store: createMemoryStore() })
    const [board, sibling] = [access("/board"), access("/board-old")]
    for (let i = 0; i < 2; i++) {
      const server = createServer({ enableIntrospection: false, name: "s", version: "1.0.0" })
      server.addRoute({ handler: (c) => c.text("x"), method: "GET", path: "/board", protected: board })
      server.addRoute({ handler: (c) => c.text("x"), method: "GET", path: "/board-old", protected: sibling })
      expect((await server.fetch(new Request(`${ORIGIN}/board`))).status).toBe(401)
      expect((await server.fetch(new Request(`${ORIGIN}/board-old`))).status).toBe(401)
    }
  })

  it("points to dashboardAccess when the built-in dashboard is in the way, and setting it works", () => {
    const build = (guardDashboard: boolean) => {
      const pages = createPageAccess<Viewer>({ baseUrl: ORIGIN, path: "/dashboard", store: createMemoryStore() })
      const server = createServer({
        dashboardAccess: guardDashboard ? pages : undefined,
        enableIntrospection: false,
        name: "s",
        version: "1.0.0",
      })
      server.addRoute({ handler: (c) => c.text("x"), method: "GET", path: "/dashboard/mine", protected: pages })
    }
    expect(() => build(false)).toThrow(/"\/dashboard" was added before.*`dashboardAccess`/)
    expect(() => build(true)).not.toThrow()
  })

  it("an expired link is refused", async () => {
    vi.useFakeTimers({ toFake: ["Date"] })
    const { pages, server } = setup(createMemoryStore(), { link: 60 })
    const link = await pages.link({ user: "alice" })
    vi.advanceTimersByTime(61_000)
    expect((await openLink(server, link)).status).toBe(410)
  })

  it("an expired page session is refused", async () => {
    vi.useFakeTimers({ toFake: ["Date"] })
    const { pages, server } = setup(createMemoryStore(), { session: 120 })
    const cookie = await signIn(server, pages)
    vi.advanceTimersByTime(60_000)
    expect((await get(server, "/dashboard", { cookie })).status).toBe(200)
    vi.advanceTimersByTime(61_000)
    expect((await get(server, "/dashboard", { cookie })).status).toBe(401)
  })

  it("guards the path and everything under it, and nothing beside it", async () => {
    const { server } = setup()
    server.addRoute({ handler: (c) => c.text("public"), method: "GET", path: "/dashboardish" })
    expect((await get(server, "/dashboard")).status).toBe(401)
    expect((await get(server, "/dashboard/data")).status).toBe(401)
    expect((await get(server, "/dashboard/anything/else")).status).toBe(401)
    expect((await get(server, "/dashboardish")).status).toBe(200)
    const refused = await get(server, "/dashboard")
    expect(await refused.text()).toContain("Open this page from the chat")
  })

  it("a state change under the guard must come from the server's own pages", async () => {
    const { pages, server } = setup()
    const cookie = await signIn(server, pages)
    const save = (origin?: string) =>
      server.fetch(
        new Request(`${ORIGIN}/dashboard/save`, {
          headers: { cookie, ...(origin === undefined ? {} : { origin }) },
          method: "POST",
        }),
      )
    expect((await save(ORIGIN)).status).toBe(200)
    expect((await save("https://evil.example")).status).toBe(403)
    expect((await save()).status).toBe(403)
  })

  it("end() signs the browser out", async () => {
    const { pages, server } = setup()
    const cookie = await signIn(server, pages)
    const out = await server.fetch(
      new Request(`${ORIGIN}/dashboard/sign-out`, { headers: { cookie, origin: ORIGIN }, method: "POST" }),
    )
    expect(out.status).toBe(200)
    expect(out.headers.get("set-cookie")).toMatch(/^somamcp-page-dashboard=; Max-Age=0; Path=\/dashboard/)
    expect((await get(server, "/dashboard", { cookie })).status).toBe(401)
  })

  it("keeps hashes, so the store holds no working link or cookie", async () => {
    const saved: Array<string> = []
    const inner = createMemoryStore()
    const store: AtomicTokenStore = {
      ...inner,
      save: (key, value, ttl) => {
        saved.push(key)
        return inner.save(key, value, ttl)
      },
    }
    const { pages, server } = setup(store)
    const link = await pages.link({ user: "alice" })
    const cookie = cookiePair(await openLink(server, link))
    const secrets = [tokenOf(link), cookie.split("=")[1] ?? ""]
    expect(saved).toHaveLength(2)
    expect(saved[0]).toMatch(/^page-link:[0-9a-f]{64}$/)
    expect(saved[1]).toMatch(/^page-session:[0-9a-f]{64}$/)
    secrets.forEach((secret) => saved.forEach((key) => expect(key).not.toContain(secret)))
  })
})

describe("page access config", () => {
  const store = createMemoryStore()

  it.each(["mcp.example.com", "https://mcp.example.com/", "https://mcp.example.com/base", "ftp://x.example"])(
    "refuses baseUrl %s",
    (baseUrl) => {
      expect(() => createPageAccess({ baseUrl, path: "/dashboard", store })).toThrow(/baseUrl must be an origin/)
    },
  )

  it.each(["/", "/dashboard/", "/a//b", "/a/../b", "/a b", "/a?x"])("refuses path %s", (path) => {
    expect(() => createPageAccess({ baseUrl: ORIGIN, path: path as `/${string}`, store })).toThrow(/path must be/)
  })

  it.each([0, -1, 1.5])("refuses lifetime %s", (seconds) => {
    expect(() => createPageAccess({ baseUrl: ORIGIN, linkLifetime: seconds, path: "/d", store })).toThrow(/lifetimes/)
    expect(() => createPageAccess({ baseUrl: ORIGIN, path: "/d", sessionLifetime: seconds, store })).toThrow(
      /lifetimes/,
    )
  })

  it.each([
    "/other",
    "/dashboardish",
    "/dashboard/_open",
    "/dashboard/_open?t=x",
    "/dashboard/../mcp",
    "/dashboard/%2e%2e/mcp",
    "/dashboard/./_open",
    "//evil.example/dashboard",
    "/dashboard/a\nb",
    "https://evil.example/dashboard",
  ])("refuses a link to %s", async (to) => {
    const pages = createPageAccess<Viewer>({ baseUrl: ORIGIN, path: "/dashboard", store })
    await expect(pages.link({ user: "a" }, to)).rejects.toThrow(/must open \/dashboard/)
  })

  it("a link can open a page under the path", async () => {
    const { pages, server } = setup()
    const opened = await openLink(server, await pages.link({ user: "a" }, "/dashboard/data?id=1"))
    expect(opened.headers.get("location")).toBe("/dashboard/data?id=1")
  })

  it("refuses a guarded route or dashboard outside the guard's path", () => {
    const pages = createPageAccess<Viewer>({ baseUrl: ORIGIN, path: "/board", store })
    const server = createServer({ enableDashboard: false, enableIntrospection: false, name: "s", version: "1.0.0" })
    expect(() =>
      server.addRoute({ handler: (c) => c.text("x"), method: "GET", path: "/elsewhere", protected: pages }),
    ).toThrow(/must sit under that path/)
    expect(() =>
      createServer({ dashboardAccess: pages, enableIntrospection: false, name: "s", version: "1.0.0" }),
    ).toThrow(/must sit under that path/)
  })

  it("a guard covering several routes mounts once", async () => {
    const { pages, server } = setup()
    // setup() already mounted it for the dashboard and three routes; one link still opens once.
    const link = await pages.link({ user: "alice" })
    expect((await openLink(server, link)).status).toBe(303)
  })
})

// The README's Cloudflare Access recipe is one of these.
describe("a hand-written page guard", () => {
  const check: MiddlewareHandler = async (c, next) => {
    if (c.req.header("x-proxy-token") !== "good") return c.text("Forbidden", 403)
    c.set("email", "a@example.com")
    await next()
  }
  const guard: PageGuard = {
    mount: (app) => {
      app.use("/dashboard/*", check)
    },
    path: "/dashboard",
  }
  const build = () => {
    const server = createServer({
      authenticate: (request) =>
        request?.headers.get("authorization") === BEARER
          ? Promise.resolve({ user: "alice" })
          : Promise.reject(new Error("no token")),
      dashboardAccess: guard,
      name: "s",
      version: "1.0.0",
    })
    server.addRoute({ handler: (c) => c.json({ email: c.get("email") }), method: "GET", path: "/dashboard/mine" })
    server.addRoute({ handler: (c) => c.text("x"), method: "GET", path: "/dashboard/again", protected: guard })
    return server
  }
  const visit = (path: string, headers: Record<string, string> = {}) =>
    build().fetch(new Request(`${ORIGIN}${path}`, { headers }))

  it("guards the built-in dashboard and everything under it, and nothing else", async () => {
    for (const path of ["/dashboard", "/dashboard/mine", "/dashboard/again"]) {
      expect((await visit(path)).status).toBe(403)
      expect((await visit(path, { authorization: BEARER })).status).toBe(403)
      expect((await visit(path, { "x-proxy-token": "good" })).status).toBe(200)
    }
    expect((await visit("/health")).status).toBe(200)
  })

  it("hands the page what it learned", async () => {
    const mine = await visit("/dashboard/mine", { "x-proxy-token": "good" })
    expect(await mine.json()).toEqual({ email: "a@example.com" })
  })

  it("guards its path with the dashboard off, whether or not a page names it", async () => {
    const server = createServer({
      artifacts: [{ content: "x", contentType: "text/plain", path: "/dashboard/artifact", type: "static" }],
      dashboardAccess: guard,
      enableDashboard: false,
      name: "s",
      version: "1.0.0",
    })
    server.addRoute({ handler: (c) => c.text("x"), method: "GET", path: "/dashboard/mine" })
    server.addRoute({ handler: (c) => c.text("x"), method: "GET", path: "/dashboard/named", protected: guard })
    const status = async (path: string, headers: Record<string, string> = {}) =>
      (await server.fetch(new Request(`${ORIGIN}${path}`, { headers }))).status
    for (const path of ["/dashboard/artifact", "/dashboard/mine", "/dashboard/named"]) {
      expect(await status(path)).toBe(403)
      expect(await status(path, { "x-proxy-token": "good" })).toBe(200)
    }
    expect(await status("/dashboard", { "x-proxy-token": "good" })).toBe(404)
    expect(await status("/health")).toBe(200)
  })
})

describe("dashboardAccess with the built-in dashboard off", () => {
  const pages = (path: `/${string}` = "/dashboard") =>
    createPageAccess<Viewer>({ baseUrl: ORIGIN, path, store: createMemoryStore() })
  const build = (dashboardAccess: PageGuard) =>
    createServer({ dashboardAccess, enableDashboard: false, enableIntrospection: false, name: "s", version: "1.0.0" })

  it("guards a page that doesn't name it, and its links open the page", async () => {
    const access = pages()
    const server = build(access)
    server.addRoute({
      handler: (c) => c.json({ viewer: access.viewer(c).orUndefined() ?? null }),
      method: "GET",
      path: "/dashboard",
    })
    expect((await server.fetch(new Request(`${ORIGIN}/dashboard`))).status).toBe(401)

    const token = new URL(await access.link({ user: "alice" })).searchParams.get("t") ?? ""
    const opened = await server.fetch(
      new Request(`${ORIGIN}/dashboard/_open`, {
        body: new URLSearchParams({ t: token }),
        headers: { origin: ORIGIN },
        method: "POST",
      }),
    )
    const cookie = (opened.headers.get("set-cookie") ?? "").split(";")[0] ?? ""
    const page = await server.fetch(new Request(`${ORIGIN}/dashboard`, { headers: { cookie } }))
    expect(await page.json()).toEqual({ viewer: { user: "alice" } })
  })

  it("refuses a page access that overlaps it, as with the dashboard on", () => {
    const server = build(pages())
    expect(() => {
      server.addRoute({
        handler: (c) => c.text("x"),
        method: "GET",
        path: "/dashboard/admin/x",
        protected: pages("/dashboard/admin"),
      })
    }).toThrow(/overlaps/)
  })

  it("guards the guard's own path when that isn't /dashboard", async () => {
    const server = build(pages("/reports"))
    server.addRoute({ handler: (c) => c.text("x"), method: "GET", path: "/reports/q1" })
    server.addRoute({ handler: (c) => c.text("x"), method: "GET", path: "/open" })
    expect((await server.fetch(new Request(`${ORIGIN}/reports/q1`))).status).toBe(401)
    expect((await server.fetch(new Request(`${ORIGIN}/open`))).status).toBe(200)
  })
})
