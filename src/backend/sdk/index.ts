import { createMcpHandler, type McpHttpHandler, type Transport } from "@modelcontextprotocol/server"
import { type Either, Map, Option, Ref, Try, Tuple, type Wire } from "functype"
import { type Context as HonoContext, type ExecutionContext, Hono, type MiddlewareHandler } from "hono"
import { cors } from "hono/cors"

import { heldScopes, missingScopes } from "../../auth/access.js"
import { insufficientScope } from "../../auth/challenge.js"
import { rejectedResponse, resolveAuthenticate, runAuthenticate } from "../../auth/resolve.js"
import type { AuthChallenge } from "../../types/auth.js"
import type { Resource, ResourceTemplate, ServerStatus, SessionAuth } from "../../types/core.js"
import type { HttpStreamConfig, ServerConfig, TransportConfig } from "../../types/server.js"
import { readBoundedText } from "../../utils/body.js"
import type { BackendAdapter, BackendSession } from "../adapter.js"
import { type AnyPrompt, type AnyTool, buildServer, type Registry } from "./handlers.js"
import { hasJsonSchema } from "./mapping.js"
import type { Listener, SdkTransports } from "./transports.js"

export type SdkBackendOptions = {
  /** MCP endpoint path when serving through `fetch`. `start({ httpStream: { endpoint } })` overrides it. Defaults to "/mcp". */
  mcpPath?: string
  /**
   * Node only (`somamcp/node`): transport for `start({ transportType: "stdio" })` in place of the process's
   * stdin/stdout, e.g. a `StdioServerTransport` over a Unix socket.
   */
  stdioTransport?: Transport
}

const DEFAULT_MCP_PATH = "/mcp"
/** The SDK's own default for `maxRequestBodySize`. */
const DEFAULT_MAX_REQUEST_BODY_SIZE = 4 * 1024 * 1024
/**
 * How much of a rejected request is read to find its id. Anyone can send one, so it reads
 * no more than a normal call needs; a bigger body gets a 401 with a null id.
 */
const MAX_REJECTED_BODY_SIZE = 64 * 1024
/** somamcp 1.x's default keepalive interval, kept so `streamKeepalive` means what it did. */
const DEFAULT_KEEPALIVE_MS = 20_000
const SESSION_KEY = "somamcp/session"

/** The tools a request calls: one message, or each message of a batch. */
const calledTools = (message: unknown): ReadonlyArray<string> =>
  (Array.isArray(message) ? (message as Wire<ReadonlyArray<unknown>>) : [message]).flatMap((entry) => {
    const call = entry as { method?: unknown; params?: { name?: unknown } | null } | null
    return call?.method === "tools/call" && typeof call.params?.name === "string" ? [call.params.name] : []
  })

/** Whether a listener on `host` is reached only from this machine. Unset is `localhost`; blank is every interface. */
const isLoopback = (host = "localhost"): boolean => /^(localhost|127(\.\d{1,3}){3}|::1)$/i.test(host)

const parseJson = (text: string): Option<unknown> => Try(() => JSON.parse(text) as unknown).toOption()

const nodeOnly = (transportType: TransportConfig["transportType"]): Promise<never> =>
  Promise.reject(
    new Error(
      `start({ transportType: "${transportType}" }) needs Node: use the createServer exported by somamcp/node, or serve requests with server.fetch().`,
    ),
  )

/**
 * The SDK backend, with `transports` deciding what `start()` can listen on: none
 * for the main entry (WinterTC APIs only), a port and stdio for `somamcp/node`.
 */
export const buildSdkBackend = <T extends SessionAuth = SessionAuth>(
  transports: Option<SdkTransports>,
  config: ServerConfig<T>,
  backendOptions?: Record<string, unknown>,
): BackendAdapter<T> => {
  const logger = Option(config.logger)
  const warn = (message: string): void => logger.forEach((l) => l.warn(`[somamcp/sdk] ${message}`))

  const tools = Ref(Map.empty<string, AnyTool<T>>())
  const resources = Ref(Map.empty<string, Resource<T>>())
  const templates = Ref(Map.empty<string, ResourceTemplate<T>>())
  const prompts = Ref(Map.empty<string, AnyPrompt<T>>())
  const registry: Registry<T> = {
    prompts: () => prompts.get(),
    resources: () => resources.get(),
    templates: () => templates.get(),
    tools: () => tools.get(),
  }

  /** Register under `name`, replacing any entry with the same name. */
  const put = <V>(store: Ref<Map<string, V>>, name: string, value: V): void => {
    store.set(store.get().add(Tuple<[string, V]>([name, value])))
  }
  const drop = <V>(store: Ref<Map<string, V>>, name: string): void => {
    store.set(store.get().remove(name))
  }
  const authenticate = resolveAuthenticate(config)
  const tracer = Option(config.tracer)
  const identity = {
    authRequired: authenticate.isSome(),
    name: config.name,
    version: config.version,
  }
  const { instructions } = config
  const logSdkError = (error: Error): void => logger.forEach((l) => l.error("[somamcp/sdk]", error))

  /**
   * The server for one serving unit. A plain string goes in as it is, synchronously. A function
   * runs only when the unit may answer `initialize` or `server/discover`: a 2026-07-28 request
   * names its method in a header, while a 2025 request or a stdio connection might be either.
   * @interop the SDK's server factory reports a failure by rejecting, and answers it -32603.
   */
  const serverFor = (session: Option<T>, needsInstructions: boolean, pinned = false) => {
    const base = { ...identity, pinned }
    if (typeof instructions !== "function") return buildServer(registry, { ...base, instructions }, session, tracer)
    if (!needsInstructions) return buildServer(registry, base, session, tracer)
    // Inside then(), so a synchronous throw fails the request as a rejection does.
    return Promise.resolve()
      .then(() => instructions(session.orUndefined()))
      .then((text: unknown) => {
        // Checked here, so a JavaScript caller's number or object fails loudly, not as a malformed result.
        if (typeof text !== "string")
          throw new TypeError(`[somamcp] instructions must resolve to a string, got ${typeof text}.`)
        return buildServer(registry, { ...base, instructions: text }, session, tracer)
      })
  }

  const keepAliveMs = Option(config.streamKeepalive)
    .filter((k) => k.enabled === true)
    .map((k) => k.intervalMs ?? DEFAULT_KEEPALIVE_MS)

  // In "auto" mode the SDK only streams once a notification precedes the result, and
  // keepalive frames only flow on a stream. A long, silent tool call would then get no
  // keepalive at all, which is the case streamKeepalive exists for. So when it is on,
  // always stream.
  const defaultResponseMode = keepAliveMs.fold<"auto" | "sse">(
    () => "auto",
    () => "sse",
  )

  // The session reaches the per-request factory through `authInfo`, which the SDK
  // hands over unchanged in both eras. Keying by the Request object does not work:
  // the 2025-era leg gives the factory a different Request than the one we saw.
  const createHandler = (responseMode: "auto" | "json" | "sse"): McpHttpHandler =>
    createMcpHandler(
      ({ authInfo, era, requestInfo }) =>
        serverFor(
          Option(authInfo).flatMap((a) => Option(a.extra?.[SESSION_KEY] as T)),
          era === "legacy" || Option(requestInfo?.headers.get("mcp-method")).contains("server/discover"),
        ),
      {
        keepAliveMs: keepAliveMs.orUndefined(),
        maxRequestBodySize: config.maxRequestBodySize,
        onerror: logSdkError,
        responseMode,
      },
    )

  const responseMode = Ref<"auto" | "json" | "sse">(defaultResponseMode)
  const handler = Ref(createHandler(responseMode.get()))
  const mcpPath = Ref(
    Option(backendOptions as SdkBackendOptions)
      .flatMap((o) => Option(o.mcpPath))
      .getOrElse(() => DEFAULT_MCP_PATH),
  )
  const corsMiddleware = Ref<Option<MiddlewareHandler>>(Option.none())
  const listener = Ref<Option<Listener>>(Option.none())
  // "running" from construction: a backend that can answer `fetch` is serving. start()
  // adds a listener. stop() closes it and in-flight exchanges and reports "stopped",
  // but fetch() keeps answering; serving through fetch has nothing to shut.
  const state = Ref<ServerStatus>("running")

  /** `authenticate` for one request, or for stdio's none; see `runAuthenticate`. */
  const authenticateRequest = (
    check: NonNullable<ServerConfig<T>["authenticate"]>,
    request: Option<Request>,
  ): Promise<Either<Option<unknown>, T>> => runAuthenticate<T>(() => check(request.orUndefined()))

  /** The JSON-RPC `id` of a rejected request, for its 401 body, or null. */
  const readRequestId = async (request: Request): Promise<AuthChallenge["requestId"]> => {
    if (request.method !== "POST") return null
    const limit = Math.min(config.maxRequestBodySize ?? DEFAULT_MAX_REQUEST_BODY_SIZE, MAX_REJECTED_BODY_SIZE)
    const text = await readBoundedText(request, limit)
    return text
      .flatMap(parseJson)
      .flatMap((message) => Option((message as { id?: unknown } | null)?.id))
      .filter((id) => typeof id === "string" || typeof id === "number")
      .fold<AuthChallenge["requestId"]>(
        () => null,
        (id) => id as string | number,
      )
  }

  /**
   * Answer an MCP request that failed authentication: a rejected `Response` as-is
   * (somamcp 1.x's convention, from FastMCP), else the auth provider's challenge,
   * else a plain 401.
   */
  const rejectMcp = (c: HonoContext, request: Request, failure: Option<unknown>): Promise<Response> =>
    rejectedResponse(failure).fold<Promise<Response>>(
      () =>
        Option(config.auth)
          .flatMap((auth) => Option(auth.challenge))
          .fold(
            () => Promise.resolve(c.json({ error: "Unauthorized" }, 401)),
            async (challenge) =>
              challenge({
                endpoint: mcpPath.get(),
                request,
                ...failure.fold(
                  () => ({}),
                  (error) => ({ error }),
                ),
                requestId: await readRequestId(request),
              }),
          ),
      (response) => Promise.resolve(response),
    )

  /**
   * The 403 for a call to a tool whose `requiredScopes` the session lacks. It's read here, ahead
   * of the SDK, because the SDK answers a tool's failure with a 200. Only a server with such a
   * tool reads the body twice. A body too big to read here is one the SDK refuses too.
   */
  const scopeRefusal = async (request: Request, session: T): Promise<Option<Response>> => {
    const gated = [...tools.get()].some(([, tool]) => (tool.requiredScopes ?? []).length > 0)
    if (request.method !== "POST" || !gated) return Option.none()
    const limit = config.maxRequestBodySize ?? DEFAULT_MAX_REQUEST_BODY_SIZE
    const message = (await readBoundedText(request.clone(), limit)).flatMap(parseJson)
    const required = message.fold<ReadonlyArray<string>>(
      () => [],
      (body) =>
        calledTools(body).flatMap((name) =>
          tools
            .get()
            .get(name)
            // A tool `canAccess` hides stays hidden: the SDK answers that it's unknown.
            // One that throws isn't refused here: the SDK runs it again, and reports the error.
            .filter((tool) => Try(() => !tool.canAccess || tool.canAccess(session)).getOrElse(() => false))
            .fold<ReadonlyArray<string>>(
              () => [],
              (tool) => missingScopes(tool.requiredScopes ?? [], session),
            ),
        ),
    )
    if (required.length === 0) return Option.none()
    const requestId = message
      .flatMap((body) => Option((body as { id?: unknown } | null)?.id))
      .filter((id) => typeof id === "string" || typeof id === "number")
      .fold<AuthChallenge["requestId"]>(
        () => null,
        (id) => id as string | number,
      )
    const granted = heldScopes(session)
    const distinct = required.filter((scope, at) => required.indexOf(scope) === at)
    return Option(
      await Option(config.auth)
        .flatMap((auth) => Option(auth.scopeChallenge))
        .fold<Response | Promise<Response>>(
          () => insufficientScope({ granted, requestId, required: distinct }),
          (challenge) => challenge({ endpoint: mcpPath.get(), granted, request, requestId, required: distinct }),
        ),
    )
  }

  const serveMcp = async (c: HonoContext): Promise<Response> => {
    const request = c.req.raw
    return authenticate.fold(
      () => handler.get().fetch(request),
      async (auth) =>
        (await authenticateRequest(auth, Option(request))).fold(
          (failure) => rejectMcp(c, request, failure),
          async (session) =>
            (await scopeRefusal(request, session)).fold(
              () =>
                handler.get().fetch(request, {
                  authInfo: { clientId: "", extra: { [SESSION_KEY]: session }, scopes: [], token: "" },
                }),
              (refusal) => Promise.resolve(refusal),
            ),
        ),
    )
  }

  const app = new Hono()
  // Registered first so it sees requests before artifacts and routes; it only
  // claims the MCP path, which is read per request so `start()` can move it.
  app.use("*", async (c, next) => {
    if (c.req.path !== mcpPath.get()) return next()
    return corsMiddleware.get().fold(
      () => serveMcp(c),
      async (middleware) => {
        const preflight = await middleware(c, async () => {
          c.res = await serveMcp(c)
        })
        return preflight ?? c.res
      },
    )
  })

  // The auth provider's routes (OAuth metadata and endpoints). They read the MCP
  // path per request, so they follow `start()` moving it.
  Option(config.auth)
    .flatMap((auth) => Option(auth.routes))
    .forEach((routes) =>
      routes(() => mcpPath.get()).forEach((route) => {
        app.on(Array.isArray(route.method) ? [...route.method] : [route.method], route.path, (c) => route.handler(c))
      }),
    )

  const applyHttpConfig = (http: HttpStreamConfig): void => {
    Option(http.endpoint).forEach((endpoint) => mcpPath.set(endpoint))
    Option(http.cors)
      .filter((value) => value !== false)
      .forEach((value) => corsMiddleware.set(Option(cors(value === true ? {} : (value as Parameters<typeof cors>[0])))))
    if (http.enableJsonResponse === true) {
      if (keepAliveMs.isSome())
        warn("enableJsonResponse disables streamKeepalive: JSON responses cannot carry keepalive frames.")
      responseMode.set("json")
      handler.set(createHandler("json"))
    }
    if (http.stateless === false) warn("stateful sessions are not supported by the SDK backend; serving statelessly.")
  }

  const startStdio = async (serve: SdkTransports): Promise<Listener> => {
    // stdio has no request to authenticate. As in somamcp 1.x, call authenticate
    // once with no request and serve without a session if it fails; tools gated
    // by canAccess are then hidden.
    const session = await authenticate.fold(
      () => Promise.resolve(Option.none<T>()),
      async (auth) =>
        (await authenticateRequest(auth, Option.none())).fold(
          (failure) => {
            const reason = failure.fold(
              () => "Authentication required",
              (error) => (error instanceof Error ? error.message : String(error)),
            )
            logger.forEach((l) => l.error("[somamcp/sdk] authentication failed for stdio transport:", reason))
            return Option.none<T>()
          },
          (session) => Option(session),
        ),
    )
    const transport = Option(backendOptions as SdkBackendOptions)
      .flatMap((o) => Option(o.stdioTransport))
      .orUndefined()
    return serve.stdio(() => serverFor(session, true, true), transport, logSdkError)
  }

  /**
   * An open port with nobody checking callers looks exactly like a working server, so say it.
   * On the console without a `logger`: this is the one warning a silent server must still give.
   */
  const warnIfOpen = (http: HttpStreamConfig): void => {
    if (authenticate.isSome() || isLoopback(http.host)) return
    const message = `[somamcp] Listening on ${http.host === "" ? "every interface" : http.host} with no \`authenticate\`: anyone who can reach port ${http.port} can call every tool. Require a token with createHttpAccess from "somamcp/node", or listen on "localhost".`
    logger.fold(
      () => console.warn(message),
      (l) => l.warn(message),
    )
  }

  const startHttp = (serve: SdkTransports, http: HttpStreamConfig): Promise<Listener> => {
    applyHttpConfig(http)
    warnIfOpen(http)
    return serve.http(app, http)
  }

  /**
   * What `start(transport)` listens on. Without Node transports, a bare `start()`
   * listens on nothing (it still marks the server started and connects gateways);
   * asking for a port or stdio rejects. With them, a bare `start()` means stdio,
   * as it did in somamcp 1.x.
   */
  const openListener = (transport?: TransportConfig): Promise<Option<Listener>> =>
    transports.fold(
      () => (transport ? nodeOnly(transport.transportType) : Promise.resolve(Option.none<Listener>())),
      (serve) =>
        (transport?.transportType === "httpStream" ? startHttp(serve, transport.httpStream) : startStdio(serve)).then(
          (opened) => Option(opened),
        ),
    )

  return {
    get serverState(): ServerStatus {
      return state.get()
    },

    get sessions(): ReadonlyArray<BackendSession<T>> {
      return []
    },

    addPrompt: (prompt) => {
      put(prompts, prompt.name, prompt as unknown as AnyPrompt<T>)
    },
    addResource: (resource) => {
      put(resources, resource.name, resource)
    },
    addResourceTemplate: (template) => {
      put(templates, template.name, template)
    },
    addTool: (tool) => {
      if (tool.parameters && !hasJsonSchema(tool.parameters)) {
        warn(
          `tool "${tool.name}": its schema has no ~standard.jsonSchema, so clients see an empty argument list. Use zod 4, ArkType, or Valibot with @valibot/to-json-schema.`,
        )
      }
      put(tools, tool.name, tool as unknown as AnyTool<T>)
    },

    fetch: async (request: Request, env?: object, ctx?: ExecutionContext): Promise<Response> =>
      app.fetch(request, env, ctx),
    getApp: (): Hono => app,

    // Stateless serving has no connections to report.
    on: () => {},

    removePrompt: (name) => {
      drop(prompts, name)
    },
    removeResource: (name) => {
      drop(resources, name)
    },
    removeTool: (name) => {
      drop(tools, name)
    },

    start: async (transport?: TransportConfig) => {
      if (listener.get().isSome()) {
        warn("start() called while already listening; ignoring. Call stop() first to restart.")
        return
      }
      const started = await Try.fromPromise(openListener(transport))
      // Rejects with the original error on failure, so a bad port still rejects start().
      return started.foldAsync(
        (error) => {
          state.set("error")
          return Promise.reject(error)
        },
        (opened) => {
          listener.set(opened)
          state.set("running")
        },
      )
    },

    stop: async () => {
      // Handler first: closing it aborts in-flight exchanges, which would otherwise
      // hold the listener's close open until a long streamed call finished.
      await handler.get().close()
      await listener.get().fold(
        async () => {},
        (l) => l.close(),
      )
      listener.set(Option.none())
      // A closed handler answers every request with an error; give start() a fresh one.
      handler.set(createHandler(responseMode.get()))
      state.set("stopped")
    },
  }
}

/**
 * Backend built on the official MCP TypeScript SDK 2.x (`@modelcontextprotocol/server`).
 *
 * One endpoint serves both protocol eras: the `2026-07-28` revision that current
 * Claude clients request first, and 2025-era clients (`initialize`). Serving is
 * stateless: every request gets a fresh SDK server built from somamcp's registry,
 * so there are no sessions, `connect`/`disconnect` never fire, and a 2025 client's
 * GET or DELETE is answered `405`.
 *
 * This is the WinterTC build: it serves through `fetch()` on any runtime with
 * web-standard `Request`/`Response`, and `start()` with a transport rejects. For a
 * port or stdio, use `createNodeBackend` from `somamcp/node`.
 */
export const createSdkBackend = <T extends SessionAuth = SessionAuth>(
  config: ServerConfig<T>,
  backendOptions?: Record<string, unknown>,
): BackendAdapter<T> => buildSdkBackend(Option.none(), config, backendOptions)
