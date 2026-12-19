import type { DirectLogger } from "functype-log"
import type { ExecutionContext, Hono } from "hono"

import type { ArtifactConfig } from "./artifacts/types.js"
import type { BackendFactory, BackendSession } from "./backend/adapter.js"
import type { BuildInfo, RuntimeInfo } from "./buildInfo.js"
import type { GatewayConfig, GatewayManagerFactory, GatewayManagerInstance } from "./gateway/types.js"
import type { PageGuard } from "./pages/access.js"
import type { TelemetryCollector, ToolCaptureConfig } from "./telemetry/TelemetryCollector.js"
import type {
  Prompt,
  PromptArgument,
  Resource,
  ResourceTemplate,
  SchemaParams,
  ServerStatus,
  SessionAuth,
  Tool,
} from "./types/core.js"
import type { RouteConfig } from "./types/routes.js"
import type { ServerConfig, TransportConfig } from "./types/server.js"

export type SomaServerOptions<T extends SessionAuth = SessionAuth> = ServerConfig<T> & {
  artifacts?: ReadonlyArray<ArtifactConfig>
  /**
   * Backend implementation. Defaults to the MCP SDK 2.x backend: `createSdkBackend`
   * from `somamcp`, or `createNodeBackend` (the same, plus a port and stdio) from
   * `somamcp/node`.
   */
  backend?: BackendFactory<T>
  /** Options for the backend; the SDK backends take `SdkBackendOptions`. */
  backendOptions?: Record<string, unknown>
  build?: BuildInfo
  /**
   * Who may open the built-in `/dashboard`, instead of `authenticate`: a guard with the `path`
   * `/dashboard`, such as page links from `createPageAccess`. Everyone it lets in sees every tool,
   * resource, prompt and gateway address. With `enableDashboard: false` it still guards its path,
   * for pages of your own there.
   */
  dashboardAccess?: PageGuard
  enableDashboard?: boolean
  enableHealthEndpoint?: boolean
  enableInfoEndpoint?: boolean
  enableIntrospection?: boolean
  /**
   * Builds the manager that connects `gateways`: `createGatewayManager` from `somamcp/gateway`.
   * The main entry needs it whenever `gateways` is set, and throws without it, because the
   * manager brings the MCP SDK client and a server without gateways shouldn't bundle that.
   * `somamcp/node` passes it by default.
   */
  gatewayManager?: GatewayManagerFactory
  gateways?: ReadonlyArray<GatewayConfig>
  healthDetailPath?: string
  healthPath?: string
  infoPath?: string
  introspectionPrefix?: string
  logLayer?: DirectLogger
  telemetry?: TelemetryCollector
}

export type ServerHealth = {
  activeSessions: number
  gateways: {
    connected: number
    total: number
  }
  name: string
  startedAt: number
  status: ServerStatus
  uptime: number
}

export type ServerCapabilities = {
  prompts: ReadonlyArray<{ description?: string; name: string }>
  resources: ReadonlyArray<{ description?: string; name: string; uri: string }>
  tools: ReadonlyArray<{ description?: string; name: string }>
}

export type CapabilitiesSummary = {
  prompts: number
  resources: number
  tools: number
}

export type ServerInfo = {
  build: BuildInfo
  capabilities: CapabilitiesSummary
  name: string
  runtime: RuntimeInfo
  version: string
}

export type ToolOptions<T extends SessionAuth = SessionAuth, P extends SchemaParams = SchemaParams> = Tool<T, P> & {
  captureConfig?: ToolCaptureConfig
}

/**
 * A list of tools, each with its own parameter schema. Mapping over the tuple keeps one
 * schema per element, so tools with different schemas share an array and each `execute`
 * still has its own typed `args`. A `Tool[]` or `ReadonlyArray<Tool>` fits it too.
 *
 * A mixed list built before the call needs to stay a tuple: `const tools = [shout, double]`
 * is an array of a union, and each `execute` is checked against every schema. Write
 * `[shout, double] as const`, or annotate it as `readonly [typeof shout, typeof double]`.
 * An explicit type argument is a tuple too: `addTools<[typeof schema]>([...])`.
 *
 * `Ps` is `unknown[]`, and each element is narrowed to `SchemaParams` on its own: a tool
 * without `parameters` infers `unknown`, which under a `SchemaParams[]` constraint would
 * fail inference for the whole array and leave every tool's `args` untyped.
 */
export type ToolOptionsList<T extends SessionAuth, Ps extends readonly unknown[]> = {
  [K in keyof Ps]: ToolOptions<T, Ps[K] & SchemaParams>
}

export type SomaServerInstance<T extends SessionAuth = SessionAuth> = {
  readonly name: string
  readonly serverState: ServerStatus
  readonly sessions: ReadonlyArray<BackendSession<T>>
  addPrompt: <Args extends ReadonlyArray<PromptArgument<T>>>(prompt: Prompt<T, Args>) => void
  addPrompts: <Args extends ReadonlyArray<PromptArgument<T>>>(prompts: ReadonlyArray<Prompt<T, Args>>) => void
  addResource: (resource: Resource<T>) => void
  addResources: (resources: ReadonlyArray<Resource<T>>) => void
  addResourceTemplate: (template: ResourceTemplate<T>) => void
  addRoute: (route: RouteConfig) => void
  /** Register a tool. `captureConfig` sets its telemetry capture level and redaction. */
  addTool: <P extends SchemaParams>(tool: ToolOptions<T, P>) => void
  /** Register several tools; each keeps its own parameter schema. */
  addTools: <Ps extends readonly unknown[]>(tools: ToolOptionsList<T, Ps>) => void
  /**
   * Web-standard request handler covering both MCP calls and registered
   * artifacts/routes. This is the entry point on Workers and other fetch runtimes:
   * `export default { fetch: (req, env, ctx) => server.fetch(req, env, ctx) }`. On Workers, pass
   * `ctx`: the OAuth token endpoint hands its work to `ctx.waitUntil`, so a client that hangs up
   * mid-refresh doesn't stop the refresh before its answer is kept.
   */
  fetch: (request: Request, env?: object, ctx?: ExecutionContext) => Promise<Response>
  getApp: () => Hono
  getCapabilities: () => ServerCapabilities
  getGatewayManager: () => GatewayManagerInstance
  getHealth: () => ServerHealth
  getInfo: () => ServerInfo
  removePrompt: (name: string) => void
  removeResource: (name: string) => void
  removeTool: (name: string) => void
  start: (options?: TransportConfig) => Promise<void>
  stop: () => Promise<void>
}
