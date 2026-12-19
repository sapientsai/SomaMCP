import { Option, Ref } from "functype"
import type { ExecutionContext, Hono } from "hono"

import { registerArtifacts } from "./artifacts/ArtifactManager.js"
import { createDashboardArtifact } from "./artifacts/DashboardArtifact.js"
import { createHealthArtifact, createHealthDetailArtifact } from "./artifacts/HealthArtifact.js"
import { createInfoArtifact } from "./artifacts/InfoArtifact.js"
import type { ArtifactAuthenticate, ArtifactConfig } from "./artifacts/types.js"
import type { Authenticate } from "./auth/index.js"
import { createAuthMiddleware } from "./auth/index.js"
import { resolveAuthenticate } from "./auth/resolve.js"
import type { BackendFactory, BackendSession } from "./backend/adapter.js"
import { getRuntimeInfo, resolveBuildInfo } from "./buildInfo.js"
import { noGateways } from "./gateway/none.js"
import { createProxiedTools } from "./gateway/toolProxy.js"
import type { GatewayConfig, GatewayManagerFactory, GatewayManagerInstance } from "./gateway/types.js"
import { createInfoTool } from "./introspection/infoTool.js"
import { checkGuarded, isPageGuard } from "./pages/access.js"
import { createLogLayerTelemetry } from "./telemetry/LogLayerTelemetry.js"
import { NoopTelemetry } from "./telemetry/NoopTelemetry.js"
import type { TelemetryCollector } from "./telemetry/TelemetryCollector.js"
import { wrapPrompt, wrapResource, wrapTool } from "./telemetry/telemetryWrapper.js"
import type {
  ServerCapabilities,
  ServerHealth,
  ServerInfo,
  SomaServerInstance,
  SomaServerOptions,
  ToolOptions,
  ToolOptionsList,
} from "./types.js"
import type { ResourceTemplate, SchemaParams, SessionAuth } from "./types/core.js"
import type { RouteConfig } from "./types/routes.js"
import type { TransportConfig } from "./types/server.js"

/**
 * The manager for `gateways`. With none configured, a manager that connects nothing, so no MCP
 * client is loaded.
 * @interop Refused when the server is created: gateways set without a manager would never
 * connect, and the factory has no other way to report a bad config.
 */
const gatewayManagerFor = (
  gateways: ReadonlyArray<GatewayConfig>,
  factory: GatewayManagerFactory | undefined,
  telemetry: TelemetryCollector,
): GatewayManagerInstance => {
  if (factory !== undefined) return factory(telemetry)
  if (gateways.length === 0) return noGateways
  throw new Error(
    '[somamcp] gateways need `gatewayManager: createGatewayManager` from "somamcp/gateway". It lives there so a server without gateways never bundles the MCP client. somamcp/node passes it for you.',
  )
}

/**
 * Backend-agnostic server core.
 *
 * `backend` is required here on purpose: each entry binds its own default.
 * `somamcp` binds createSdkBackend, which serves through `fetch` only, and
 * `somamcp/node` binds createNodeBackend, which can also listen. A default here
 * would put the choice, and anything Node-only, in front of every entry.
 *
 * `gatewayManager` gets no default here either, on any entry, for the same reason: the real one
 * loads the MCP client. Pass `createGatewayManager` from `somamcp/gateway` with `gateways`.
 */
export const createServerCore = <T extends SessionAuth = SessionAuth>(
  options: SomaServerOptions<T> & { backend: BackendFactory<T> },
): SomaServerInstance<T> => {
  const {
    artifacts,
    backend: backendFactory,
    backendOptions,
    build: buildOverride,
    dashboardAccess,
    enableDashboard,
    enableHealthEndpoint,
    enableInfoEndpoint,
    enableIntrospection,
    gatewayManager: gatewayManagerFactory,
    gateways,
    healthDetailPath,
    healthPath,
    infoPath,
    introspectionPrefix,
    logLayer,
    telemetry: telemetryOption,
    ...serverConfig
  } = options

  const serverName = serverConfig.name
  const serverVersion = serverConfig.version
  const build = resolveBuildInfo(buildOverride)
  const runtime = getRuntimeInfo()
  const prefix = introspectionPrefix ?? ""

  const telemetry: TelemetryCollector =
    telemetryOption ?? (logLayer ? createLogLayerTelemetry(logLayer) : NoopTelemetry)
  const backend = backendFactory(serverConfig, backendOptions)
  // An explicit `authenticate`, else the auth provider's, for artifacts and protected routes.
  const authenticate = resolveAuthenticate(serverConfig)
  const gatewayManager = gatewayManagerFor(gateways ?? [], gatewayManagerFactory, telemetry)

  const registeredTools = Ref<ServerCapabilities["tools"]>([])
  const registeredResources = Ref<ServerCapabilities["resources"]>([])
  const registeredPrompts = Ref<ServerCapabilities["prompts"]>([])

  const startedAt = Ref(0)

  // Register gateways
  gateways?.forEach((config) => gatewayManager.add(config))

  const getHealth = (): ServerHealth => {
    const started = startedAt.get()
    const uptime = started > 0 ? Date.now() - started : 0
    return {
      activeSessions: backend.sessions.length,
      gateways: {
        connected: gatewayManager.connectedCount,
        total: gatewayManager.totalCount,
      },
      name: serverName,
      startedAt: started,
      status: backend.serverState,
      uptime,
    }
  }

  const getCapabilities = (): ServerCapabilities => ({
    prompts: registeredPrompts.get(),
    resources: registeredResources.get(),
    tools: registeredTools.get(),
  })

  const getInfo = (): ServerInfo => ({
    build,
    capabilities: {
      prompts: registeredPrompts.get().length,
      resources: registeredResources.get().length,
      tools: registeredTools.get().length,
    },
    name: serverName,
    runtime,
    version: serverVersion,
  })

  /**
   * Record a tool in the capability inventory.
   *
   * Every path that reaches `backend.addTool` must also come through here, or
   * the tool is served but invisible to `info` / `getCapabilities()` — which is
   * how `info` itself, and proxied gateway tools, went uncounted.
   *
   * Deduplicated by name: `start()` may run more than once, and MCP tool names
   * are unique, so re-registering must not inflate the count.
   */
  const trackTool = (tool: { description?: string; name: string }): void => {
    registeredTools.update((tools) =>
      tools.some((registered) => registered.name === tool.name)
        ? tools
        : [...tools, { description: tool.description, name: tool.name }],
    )
  }

  /**
   * Drop a capability from the inventory by name.
   *
   * Skipped when the backend cannot actually remove anything (the edge backend
   * only warns), because a capability that is still served must still be counted.
   */
  const untrack = <E extends { name: string }>(inventory: Ref<ReadonlyArray<E>>, name: string): void => {
    if (backend.supportsRemoval === false) return
    inventory.update((entries) => entries.filter((entry) => entry.name !== name))
  }

  // Register introspection MCP tool (default: enabled). Only `info` — safe for agents.
  if (enableIntrospection !== false) {
    const infoTool = createInfoTool<T>(() => getInfo(), `${prefix}info`)
    backend.addTool(infoTool)
    trackTool(infoTool)
  }

  // Register artifacts on the Hono app
  const allArtifacts: ReadonlyArray<ArtifactConfig> = [
    ...(artifacts ?? []),
    ...(enableHealthEndpoint !== false
      ? [
          createHealthArtifact(() => getHealth(), healthPath),
          createHealthDetailArtifact(() => getHealth(), healthDetailPath),
        ]
      : []),
    ...(enableInfoEndpoint !== false ? [createInfoArtifact(() => getInfo(), infoPath)] : []),
    ...(enableDashboard !== false
      ? [
          createDashboardArtifact(
            () => getHealth(),
            () => getCapabilities(),
            () => gatewayManager.getInfoAll(),
            dashboardAccess,
          ),
        ]
      : []),
  ]
  // With the dashboard off no artifact carries its guard, so mount it here, ahead of every page:
  // pages under the guard's path that count on it would otherwise be open to anyone.
  if (enableDashboard === false) Option(dashboardAccess).forEach((guard) => guard.mount(backend.getApp()))
  if (allArtifacts.length > 0) {
    registerArtifacts(
      backend.getApp(),
      allArtifacts,
      authenticate.map((check) => check as ArtifactAuthenticate).orUndefined(),
    )
  }

  // Wire session telemetry
  backend.on("connect", ({ session }) => {
    telemetry.recordEvent({
      data: { sessionId: (session as BackendSession<T>).sessionId },
      name: serverName,
      timestamp: Date.now(),
      type: "session.connect",
    })
  })
  backend.on("disconnect", ({ session }) => {
    telemetry.recordEvent({
      data: { sessionId: (session as BackendSession<T>).sessionId },
      name: serverName,
      timestamp: Date.now(),
      type: "session.disconnect",
    })
  })

  const addTool = <P extends SchemaParams>(tool: ToolOptions<T, P>): void => {
    const wrapped = wrapTool(tool, telemetry, tool.captureConfig)
    backend.addTool(wrapped)
    trackTool(tool)
  }

  const addResource = (resource: Parameters<SomaServerInstance<T>["addResource"]>[0]): void => {
    const wrapped = wrapResource(resource, telemetry)
    backend.addResource(wrapped)
    registeredResources.update((resources) => [
      ...resources,
      { description: resource.description, name: resource.name, uri: resource.uri },
    ])
  }

  const addPrompt = (prompt: Parameters<SomaServerInstance<T>["addPrompt"]>[0]): void => {
    const wrapped = wrapPrompt(prompt, telemetry)
    backend.addPrompt(wrapped)
    registeredPrompts.update((prompts) => [...prompts, { description: prompt.description, name: prompt.name }])
  }

  const addRoute = (route: RouteConfig): void => {
    const app = backend.getApp()
    const methods = Array.isArray(route.method) ? [...route.method] : [route.method]
    if (isPageGuard(route.protected)) {
      checkGuarded(route.protected, route.path)
      route.protected.mount(app)
    } else if (route.protected) {
      app.use(
        route.path,
        createAuthMiddleware({
          authenticate: authenticate.map((check) => check as Authenticate).orUndefined(),
          onUnauthorized: route.onUnauthorized,
        }),
      )
    }
    app.on(methods, route.path, (c) => route.handler(c))
  }

  return {
    get name() {
      return serverName
    },
    get serverState() {
      return backend.serverState
    },
    get sessions() {
      return backend.sessions
    },

    addPrompt,
    addPrompts: (prompts: Parameters<SomaServerInstance<T>["addPrompts"]>[0]): void => {
      prompts.forEach(addPrompt)
    },

    addResource,
    addResources: (resources: Parameters<SomaServerInstance<T>["addResources"]>[0]): void => {
      resources.forEach(addResource)
    },

    addResourceTemplate: (template: ResourceTemplate<T>): void => {
      backend.addResourceTemplate(template)
    },

    addRoute,

    addTool,
    addTools: <Ps extends readonly unknown[]>(tools: ToolOptionsList<T, Ps>): void => {
      tools.forEach((tool) => addTool(tool))
    },

    fetch: async (request: Request, env?: object, ctx?: ExecutionContext): Promise<Response> =>
      backend.fetch ? backend.fetch(request, env, ctx) : backend.getApp().fetch(request, env, ctx),

    getApp: (): Hono => backend.getApp(),

    getCapabilities,

    getGatewayManager: () => gatewayManager,

    getHealth,

    getInfo,

    // The inventory has to shrink too, or capability counts drift upward as
    // capabilities are removed.
    removePrompt: (name: string): void => {
      backend.removePrompt(name)
      untrack(registeredPrompts, name)
    },

    removeResource: (name: string): void => {
      backend.removeResource(name)
      untrack(registeredResources, name)
    },

    removeTool: (name: string): void => {
      backend.removeTool(name)
      untrack(registeredTools, name)
    },

    async start(transport?: TransportConfig): Promise<void> {
      startedAt.set(Date.now())

      telemetry.recordEvent({
        name: serverName,
        timestamp: startedAt.get(),
        type: "server.start",
      })

      await backend.start(transport)

      // Connect gateways and proxy their tools
      await gatewayManager.connectAll()

      gatewayManager
        .getAll()
        .filter((gateway) => gateway.status === "connected" && gateway.config.proxyTools !== false)
        .forEach((gateway) => {
          createProxiedTools<T>(gateway, telemetry).forEach((tool) => {
            backend.addTool(tool)
            trackTool(tool)
          })
        })
    },

    async stop(): Promise<void> {
      await gatewayManager.disconnectAll()
      await backend.stop()

      telemetry.recordEvent({
        name: serverName,
        timestamp: Date.now(),
        type: "server.stop",
      })

      if (telemetry.flush) {
        await telemetry.flush()
      }
    },
  }
}
