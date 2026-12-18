import type {
  CallToolResult,
  GetPromptResult,
  Implementation,
  ReadResourceResult,
  ServerContext,
  Tool as SdkTool,
} from "@modelcontextprotocol/server"
import { TRACEPARENT_META_KEY, TRACESTATE_META_KEY } from "@modelcontextprotocol/server"
import { Option } from "functype"

import { readTraceContext } from "../../telemetry/traceContext.js"
import type {
  Completion,
  Content,
  ContentResult,
  Context,
  PromptResult,
  ResourceResult,
  SchemaParams,
  SessionAuth,
} from "../../types/core.js"

// ── Schemas ───────────────────────────────────────────────────────────

/**
 * The slice of Standard JSON Schema (`~standard.jsonSchema`) the SDK needs to
 * advertise a tool's shape. zod 4, ArkType and Valibot (via
 * `@valibot/to-json-schema`) implement it; somamcp's `SchemaParams` only promises
 * `validate`, so it is read structurally here.
 */
type JsonSchemaCapable = {
  "~standard": { jsonSchema?: { input: (options: { target: string }) => Record<string, unknown> } }
}

type ObjectSchema = SdkTool["inputSchema"]

const EMPTY_OBJECT_SCHEMA: ObjectSchema = { properties: {}, type: "object" }

/** Whether the schema can describe itself as JSON Schema, which clients need to see its arguments. */
export const hasJsonSchema = (params: SchemaParams): boolean =>
  Option((params as JsonSchemaCapable)["~standard"].jsonSchema).isSome()

/** JSON Schema for a tool's arguments; an empty object schema when the schema can't produce one. */
export const toJsonSchema = (params: Option<SchemaParams>): ObjectSchema =>
  params
    .flatMap((p) => Option((p as JsonSchemaCapable)["~standard"].jsonSchema))
    .map((js) => js.input({ target: "draft-2020-12" }) as ObjectSchema)
    .getOrElse(() => EMPTY_OBJECT_SCHEMA)

// ── Results ───────────────────────────────────────────────────────────

/** somamcp tools may return a string, one Content part, a full ContentResult, or nothing. */
export const toCallResult = (result: Content | ContentResult | string | void): CallToolResult => {
  if (typeof result === "string") return { content: [{ text: result, type: "text" }] }
  if (result === undefined) return { content: [] }
  if ("content" in result) return result as CallToolResult
  return { content: [result] } as CallToolResult
}

export const errorResult = (message: string): CallToolResult => ({
  content: [{ text: message, type: "text" }],
  isError: true,
})

/** Every result is served; resources are not truncated to their first entry. */
export const toReadResult = (
  loaded: ResourceResult | ReadonlyArray<ResourceResult>,
  defaults: { mimeType?: string; uri: string },
): ReadResourceResult => ({
  contents: (Array.isArray(loaded) ? loaded : [loaded]).map((r) => ({
    ...(r._meta ? { _meta: r._meta } : {}),
    mimeType: r.mimeType ?? defaults.mimeType,
    uri: r.uri ?? defaults.uri,
    ...("blob" in r ? { blob: r.blob } : { text: r.text }),
  })),
})

/**
 * A bare string prompt result becomes one user message, as FastMCP does. The prompt's own
 * description goes on the result too, unless `load` gave one.
 */
export const toPromptResult = (loaded: PromptResult, description?: string): GetPromptResult => {
  const result: GetPromptResult =
    typeof loaded === "string"
      ? { messages: [{ content: { text: loaded, type: "text" }, role: "user" }] }
      : (loaded as GetPromptResult)
  return description === undefined || result.description !== undefined ? result : { ...result, description }
}

const EMPTY_COMPLETION: Completion = { values: [] }

export const toCompleteResult = (completion: Option<Completion>) => {
  const found = completion.getOrElse(() => EMPTY_COMPLETION)
  // A copy: the SDK's result type takes a mutable array.
  return { completion: { ...found, values: Array.from(found.values) } }
}

/** Completion from a fixed list of allowed values, filtered by the typed prefix. */
export const completeFromEnum = (values: ReadonlyArray<string>, prefix: string): Completion => {
  const matches = values.filter((v) => v.startsWith(prefix))
  return { total: matches.length, values: matches }
}

// ── Context ───────────────────────────────────────────────────────────

const CLIENT_INFO_META_KEY = "io.modelcontextprotocol/clientInfo"

type LogLevel = "debug" | "error" | "info" | "warning"

/**
 * The somamcp `Context` for one request. Logging and progress travel as
 * notifications on the request's own response stream, so they work in both
 * protocol eras and in stateless mode.
 */
const namesItself = (info: { readonly name: unknown; readonly version: unknown }): boolean =>
  typeof info.name === "string" && typeof info.version === "string"

export const createToolContext = <T extends SessionAuth>(
  ctx: ServerContext,
  session: Option<T>,
  toolName: string,
  connectionClient: Option<Implementation> = Option.none(),
): Context<T> => {
  // Notifications are best-effort: they reject once the client has hung up, and a
  // rejection nobody awaits would take the process down (FastMCP swallows them too).
  const notify = (notification: Parameters<typeof ctx.mcpReq.notify>[0]): Promise<void> =>
    ctx.mcpReq.notify(notification).catch(() => {})
  const log =
    (level: LogLevel) =>
    (message: string, data?: unknown): void => {
      ctx.mcpReq.log(level, data === undefined ? message : { data, message }).catch(() => {})
    }
  const progressToken = Option(ctx.mcpReq._meta?.progressToken)
  // A 2026-07-28 request carries it; a 2025 connection sent it once, during `initialize`. The SDK
  // validates the envelope only on 2026-07-28 requests, so a 2025 request's `_meta` can hold anything.
  const clientInfo = Option(ctx.mcpReq.envelope?.[CLIENT_INFO_META_KEY])
    .filter(namesItself)
    .orElse(() => connectionClient)
  const meta = ctx.mcpReq._meta
  const trace = readTraceContext(meta?.[TRACEPARENT_META_KEY], meta?.[TRACESTATE_META_KEY])

  return {
    client: {
      name: clientInfo.map((info) => info.name).orUndefined(),
      version: clientInfo.map((info) => info.version).orUndefined(),
    },
    log: { debug: log("debug"), error: log("error"), info: log("info"), warn: log("warning") },
    reportProgress: async ({ progress, total }) => {
      await progressToken.fold(
        async () => {},
        (token) => notify({ method: "notifications/progress", params: { progress, progressToken: token, total } }),
      )
    },
    requestId: String(ctx.mcpReq.id),
    session: session.orUndefined(),
    sessionId: ctx.sessionId,
    // Same custom notification FastMCP sends, so clients that read it keep working.
    streamContent: async (content) => {
      await notify({
        method: "notifications/tool/streamContent",
        params: { content: Array.isArray(content) ? content : [content], toolName },
      })
    },
    trace: trace.orUndefined(),
  }
}
