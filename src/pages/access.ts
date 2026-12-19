// Page links: how a person opens a server's pages in a browser tab.
//
// A tool call is already signed in, so it asks for a link. The link is single-use and short-lived, and
// opening it trades it for a cookie that reaches only this path. The cookie is checked here, never by the
// server's `authenticate`, so it can't make tool calls: if `/mcp` accepted it, any website could call
// tools from a browser that had opened a page.

import { List, Option, Set, Try, type Wire } from "functype"
import type { Context as HonoContext, Hono, MiddlewareHandler } from "hono"

import type { AtomicTokenStore } from "../oauth/stores/types.js"
import { randomBytes, sha256, toBase64Url, toHex } from "../utils/bytes.js"
import { confirmScreen, expiredScreen, forbiddenScreen, methodScreen, signedOutScreen } from "./screens.js"

export type PageAccessConfig = {
  /** The server's public origin, such as `https://mcp.example.com`. Links start with it; the Host header is never used. */
  baseUrl: string
  /** Seconds a link stays usable. Default 300. */
  linkLifetime?: number
  /** The path the cookie reaches. It and everything under it are guarded. */
  path: `/${string}`
  /** Seconds a page session lasts once a link is opened. Default 3600. It doesn't extend itself. */
  sessionLifetime?: number
  /**
   * Where links and page sessions are kept. `take` must be atomic, or a link could be opened twice.
   * `createMemoryStore` is per process, and per isolate on Workers, so a link made in one isolate may
   * fail in another: use a shared store such as `createDurableObjectStore` there.
   */
  store: AtomicTokenStore
}

/**
 * What `protected` takes on an artifact or a route: a check of its own, separate from `authenticate`.
 * `createPageAccess` makes one. A hand-written one works too, such as a check of a proxy's signed token.
 */
export type PageGuard = {
  /**
   * Adds the guard's check to `app`, for `path` and everything under it. The server calls it for each
   * artifact or route the guard protects, so it may run more than once on one app.
   */
  readonly mount: (app: Hono) => void
  readonly path: `/${string}`
}

/**
 * `V` is who is looking, as the tool chose to record it: JSON, and only what the page needs, such as
 * `{ user: session.claims.sub }`. Never pass `context.session` whole: it may hold the provider's tokens.
 */
export type PageAccess<V> = PageGuard & {
  /** Ends the page session this request carries, if any. */
  readonly end: (c: HonoContext) => Promise<void>
  /** A single-use link that opens `to` (default: `path`) in a browser, for `viewer`. Call it from a tool. */
  readonly link: (viewer: V, to?: string) => Promise<string>
  /** Who opened the page, on a request the guard let through. */
  readonly viewer: (c: HonoContext) => Option<V>
}

type LinkRecord<V> = { to: string; viewer: V }
type SessionRecord<V> = { viewer: V }

const LINK_PREFIX = "page-link:"
const SESSION_PREFIX = "page-session:"
const SAFE_METHODS = Set.of("GET", "HEAD", "OPTIONS")

const isOrigin = (baseUrl: string): boolean =>
  Try(() => new URL(baseUrl))
    .toOption()
    .exists((url) => (url.protocol === "https:" || url.protocol === "http:") && url.origin === baseUrl)

const PATH_PATTERN = /^\/[A-Za-z0-9._~\-/]*$/

/** @interop Refused when the access is created: the factory has no other way to report a bad config. */
const checkConfig = ({ baseUrl, path, linkLifetime, sessionLifetime }: PageAccessConfig): void => {
  if (!isOrigin(baseUrl))
    throw new Error(
      `[somamcp] page access baseUrl must be an origin such as https://mcp.example.com, with no path or trailing slash; got "${baseUrl}"`,
    )
  if (
    !PATH_PATTERN.test(path) ||
    path === "/" ||
    path.endsWith("/") ||
    path.includes("//") ||
    new URL(`${baseUrl}${path}`).pathname !== path
  )
    throw new Error(`[somamcp] page access path must be a path such as /dashboard, not the root; got "${path}"`)
  List.of(linkLifetime, sessionLifetime).forEach((seconds) => {
    if (seconds !== undefined && !(Number.isInteger(seconds) && seconds > 0))
      throw new Error(`[somamcp] page access lifetimes are whole seconds above 0; got ${String(seconds)}`)
  })
}

/** Whether `target` is `path` or under it. */
const isUnder = (path: string, target: string): boolean => target === path || target.startsWith(`${path}/`)

const readCookie = (header: string, name: string): Option<string> =>
  Option(
    header
      .split(";")
      .map((pair) => pair.trim())
      .find((pair) => pair.startsWith(`${name}=`)),
  ).map((pair) => pair.slice(name.length + 1))

const NO_STORE = { "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" }

/** The paths guarded on each app, so a guard can tell when it would overlap another. */
const guardedPaths = new WeakMap<Hono, List<string>>()

export const createPageAccess = <V>(config: PageAccessConfig): PageAccess<V> => {
  checkConfig(config)
  const { baseUrl, path, store } = config
  const linkLifetime = config.linkLifetime ?? 300
  const sessionLifetime = config.sessionLifetime ?? 3600
  const secure = baseUrl.startsWith("https:")
  const openPath = `${path}/_open`
  // One cookie per guarded path, so two guards on one server don't overwrite each other.
  const cookieName = `${secure ? "__Secure-" : ""}somamcp-page${path.replace(/[^A-Za-z0-9]/g, "-")}`
  const setCookie = (value: string, maxAge: number): string =>
    `${cookieName}=${value}; Max-Age=${String(maxAge)}; Path=${path}; HttpOnly; SameSite=Lax${secure ? "; Secure" : ""}`

  /**
   * The store keeps a hash, so reading the store doesn't hand out working links or cookies. The guard's
   * own address is hashed in too: guards and servers can share a store, and a link or a cookie for one
   * must mean nothing to another.
   */
  const keyFor = async (prefix: string, token: string): Promise<string> =>
    `${prefix}${toHex(await sha256(`${baseUrl}${path} ${token}`))}`

  const viewers = new WeakMap<Request, V>()
  const mounted = new WeakSet<Hono>()

  /**
   * A form post or a state change counts only from this server's own pages. Chrome sends `Origin: null`
   * from a page whose `Referrer-Policy` is `no-referrer`, so then the browser's own `Sec-Fetch-Site`
   * decides. A bare `null` isn't enough: a sandboxed frame on any site sends it too.
   */
  const sameOrigin = (request: Request): boolean => {
    const origin = request.headers.get("origin")
    return origin === baseUrl || (origin === "null" && request.headers.get("sec-fetch-site") === "same-origin")
  }

  /** Whether a link may open `to`: a path, with a query or not, that a browser reads just as it is written. */
  const opens = (to: string): boolean =>
    Try(() => new URL(to, baseUrl))
      .toOption()
      .exists(
        (url) =>
          url.origin === baseUrl &&
          `${url.pathname}${url.search}${url.hash}` === to &&
          isUnder(path, url.pathname) &&
          !isUnder(openPath, url.pathname),
      )

  /** @interop A tool calls it, and a bad `to` is a bug in that tool: it fails the call. */
  const link = async (viewer: V, to: string = path): Promise<string> => {
    if (!opens(to)) throw new Error(`[somamcp] a page link must open ${path} or a path under it; got "${to}"`)
    const token = toBase64Url(randomBytes(32))
    const record: LinkRecord<V> = { to, viewer }
    await store.save(await keyFor(LINK_PREFIX, token), record, linkLifetime)
    return `${baseUrl}${openPath}?t=${token}`
  }

  const sessionFor = async (request: Request): Promise<Option<SessionRecord<V>>> => {
    const cookie = readCookie(request.headers.get("cookie") ?? "", cookieName)
    return cookie.fold(
      () => Promise.resolve(Option.none<SessionRecord<V>>()),
      async (value) =>
        Option((await store.get(await keyFor(SESSION_PREFIX, value))) as Wire<SessionRecord<V> | null | undefined>),
    )
  }

  // GET only shows a button: fetching the link, as previews and clients do, mustn't use it up.
  const showConfirm = async (c: HonoContext): Promise<Response> => {
    const token = c.req.query("t") ?? ""
    const live = token !== "" && Option(await store.get(await keyFor(LINK_PREFIX, token))).isSome()
    return live ? confirmScreen(openPath, token) : expiredScreen()
  }

  const open = async (c: HonoContext): Promise<Response> => {
    if (!sameOrigin(c.req.raw)) return forbiddenScreen()
    const form = await c.req.parseBody()
    const token = typeof form["t"] === "string" ? form["t"] : ""
    if (token === "") return expiredScreen()
    const linkKey = await keyFor(LINK_PREFIX, token)
    const found = Option((await store.get(linkKey)) as Wire<LinkRecord<V> | null | undefined>)
    return found.foldAsync(
      () => Promise.resolve(expiredScreen()),
      (link) => startSession(link, linkKey),
    )
  }

  /** The session is saved first, so a store that fails to leaves the link good. `take` then picks one opener. */
  const startSession = async ({ to, viewer }: LinkRecord<V>, linkKey: string): Promise<Response> => {
    const session = toBase64Url(randomBytes(32))
    const sessionKey = await keyFor(SESSION_PREFIX, session)
    const stored: SessionRecord<V> = { viewer }
    await store.save(sessionKey, stored, sessionLifetime)
    if (Option(await store.take(linkKey)).isNone()) {
      await store.delete(sessionKey)
      return expiredScreen()
    }
    // A 303, so the browser fetches the page with GET and the token leaves the address bar.
    return new Response(null, {
      headers: { ...NO_STORE, Location: to, "Set-Cookie": setCookie(session, sessionLifetime) },
      status: 303,
    })
  }

  const guard: MiddlewareHandler = async (c, next) => {
    if (!SAFE_METHODS.has(c.req.method) && !sameOrigin(c.req.raw)) return forbiddenScreen()
    const session = await sessionFor(c.req.raw)
    if (session.isNone()) return signedOutScreen()
    session.forEach(({ viewer }) => viewers.set(c.req.raw, viewer))
    await next()
    // A private page mustn't sit in a shared cache. Copied first: a handler may return an immutable response.
    c.res = new Response(c.res.body, c.res)
    c.res.headers.set("Cache-Control", "no-store")
  }

  /**
   * @interop Throws when the server is set up, in two cases. Guards that overlap: both would run on the
   * inner path, so the inner one's links would be refused by the outer. And a route under the path that came
   * first: Hono runs it first, so the guard would miss it.
   */
  const mount = (app: Hono): void => {
    if (mounted.has(app)) return
    const guarded = Option(guardedPaths.get(app)).getOrElse(() => List.empty<string>())
    guarded
      .find((other) => isUnder(other, path) || isUnder(path, other))
      .forEach((other) => {
        throw new Error(
          `[somamcp] page access for ${path} overlaps the one for ${other} on this server, and one can't sit inside another. Use one page access for both, or paths that don't overlap`,
        )
      })
    Option(app.routes.find((route) => isUnder(path, route.path))).forEach((earlier) => {
      throw new Error(
        `[somamcp] "${earlier.path}" was added before the page access for ${path}, which would miss it. Add a route with \`protected: <the page access>\` first. If it is the built-in dashboard, pass the page access as \`dashboardAccess\` instead, or set \`enableDashboard: false\``,
      )
    })
    mounted.add(app)
    guardedPaths.set(app, guarded.add(path))
    // These answer every method, so nothing else under the path runs for the link route, guarded or not.
    app.get(openPath, showConfirm)
    app.post(openPath, open)
    app.all(openPath, methodScreen)
    app.use(path, guard)
    app.use(`${path}/*`, guard)
  }

  const end = async (c: HonoContext): Promise<void> => {
    const cookie = readCookie(c.req.header("cookie") ?? "", cookieName)
    await cookie.fold(
      () => Promise.resolve(),
      async (value) => store.delete(await keyFor(SESSION_PREFIX, value)),
    )
    c.header("Set-Cookie", setCookie("", 0))
  }

  return {
    end,
    link,
    mount,
    path,
    viewer: (c) => Option(viewers.get(c.req.raw)),
  }
}

/** Whether `value` is a page guard rather than `protected: true`. */
export const isPageGuard = (value: unknown): value is PageGuard =>
  typeof value === "object" && value !== null && "mount" in value && "path" in value

/** @interop Throws when the server is created, unless `target` sits under the guard's path, where its cookie reaches. */
export const checkGuarded = (guard: PageGuard, target: string): void => {
  if (!isUnder(guard.path, target))
    throw new Error(
      `[somamcp] "${target}" is protected by page access for ${guard.path}, so it must sit under that path`,
    )
}
