// somamcp-owned MCP primitive types — no imports from the MCP SDK
//
// These types are intentionally plain `T | undefined` rather than `Option<T>` because:
//   1. They must be structurally compatible with the MCP SDK, StandardSchemaV1,
//      and wire-format JSON. Wrapping in `Option` would break structural assignability and
//      force consumers to import functype to construct basic MCP primitives.
//   2. They cross serialization boundaries where `undefined` means "absent field".
//
// Internal mutable state uses `Option<T>`; these public protocol types do not.
/* eslint-disable functype/prefer-option */

import type { TraceContext } from "./tracing.js"

// ── Auth ──────────────────────────────────────────────────────────────

export type SessionAuth = Record<string, unknown> | undefined

// ── Schema ────────────────────────────────────────────────────────────

/**
 * One validation failure. Only `message` is declared, as in 2.3, so `SchemaParams` fits
 * `StandardSchemaV1` both ways and any validator that fit before still does. somamcp also reads
 * Standard Schema's `path` when an issue has one: an array of keys and `{ key }` objects that
 * locates the failure in the input. Any other `path` is ignored.
 */
export type SchemaIssue = {
  readonly message: string
}

/**
 * Structural type compatible with StandardSchemaV1 (zod, valibot, etc.)
 * We define this structurally to avoid a direct dependency on @standard-schema/spec.
 */
export type SchemaParams = {
  readonly "~standard": {
    readonly version: 1
    readonly vendor: string
    readonly types?: { readonly input: unknown; readonly output: unknown } | undefined
    readonly validate: (
      value: unknown,
    ) =>
      | { value: unknown }
      | { issues: ReadonlyArray<SchemaIssue> }
      | Promise<{ value: unknown } | { issues: ReadonlyArray<SchemaIssue> }>
  }
}

export type InferSchemaOutput<P extends SchemaParams> = NonNullable<P["~standard"]["types"]>["output"] extends infer O
  ? [O] extends [never]
    ? unknown
    : O
  : unknown

// ── Content ───────────────────────────────────────────────────────────

export type TextContent = { text: string; type: "text" }
export type ImageContent = { data: string; mimeType: string; type: "image" }
export type AudioContent = { data: string; mimeType: string; type: "audio" }

export type ResourceContent = {
  resource: { blob?: string; mimeType?: string; text?: string; uri: string }
  type: "resource"
}

/** A link to a resource the client can read, as the MCP spec's `ResourceLink`. */
export type ResourceLink = {
  description?: string
  mimeType?: string
  name?: string
  /** The size of the resource's content in bytes, when known. */
  size?: number
  title?: string
  type: "resource_link"
  uri: string
}

export type Content = AudioContent | ImageContent | ResourceContent | ResourceLink | TextContent

export type ContentResult = {
  content: ReadonlyArray<Content>
  isError?: boolean
}

// ── Progress ──────────────────────────────────────────────────────────

export type Progress = { progress: number; total?: number }

// ── Context ───────────────────────────────────────────────────────────

export type Context<T extends SessionAuth = SessionAuth> = {
  /**
   * The client's own `clientInfo`. It is self-reported: any client can send any name, so use it
   * for logs and metrics, never for authorization. Both are `undefined` when the server can't
   * know: a 2025 client over stateless HTTP sends it only during `initialize`, an earlier request.
   */
  client: { name?: string | undefined; version: string | undefined }
  log: {
    debug: (message: string, data?: unknown) => void
    error: (message: string, data?: unknown) => void
    info: (message: string, data?: unknown) => void
    warn: (message: string, data?: unknown) => void
  }
  reportProgress: (progress: Progress) => Promise<void>
  requestId?: string
  session: T | undefined
  sessionId?: string
  streamContent: (content: Content | ReadonlyArray<Content>) => Promise<void>
  /**
   * W3C Trace Context for this call: the current span's when a `tracer` is set, otherwise
   * what the client sent in `_meta`, if it was valid. Pass it on when calling another service.
   */
  trace?: TraceContext
}

// ── Tool ──────────────────────────────────────────────────────────────

export type ToolAnnotations = {
  destructiveHint?: boolean
  idempotentHint?: boolean
  openWorldHint?: boolean
  readOnlyHint?: boolean
  streamingHint?: boolean
  title?: string
}

// ── MCP Apps (the `io.modelcontextprotocol/ui` extension) ──────────────
// Pages a client draws inside the conversation. somamcp passes these fields to the
// client as written. Each `ui` object also takes keys not typed here, such as the
// draft spec's `entrypoints`, so a newer field needs no somamcp release.

/** Who may call a tool: `"model"`, the agent; `"app"`, a page from this server. The client enforces it. */
export type ToolVisibility = "app" | "model"

export type ToolUiMeta = {
  [key: string]: unknown
  /** A page's setting, not a tool's: it goes in the page's `ui`, on `createUiResource` or the resource's `_meta`. */
  csp?: never
  /** A page's setting, not a tool's. */
  permissions?: never
  /** The `ui://` resource that shows this tool's result as a page. */
  resourceUri?: string
  /** Defaults to both. `["app"]` hides the tool from the agent, but the server still lists it. */
  visibility?: ReadonlyArray<ToolVisibility>
}

/** Origins a page may reach. Each list left out allows none, except `baseUriDomains` (same origin). */
export type UiResourceCsp = {
  baseUriDomains?: ReadonlyArray<string>
  connectDomains?: ReadonlyArray<string>
  frameDomains?: ReadonlyArray<string>
  resourceDomains?: ReadonlyArray<string>
}

type UiPermission = Readonly<Record<string, never>>

export type UiResourceMeta = {
  [key: string]: unknown
  csp?: UiResourceCsp
  /** A dedicated origin for the page. Its format is set by each client. */
  domain?: string
  /** Browser features the page asks for. A client may refuse them. */
  permissions?: {
    camera?: UiPermission
    clipboardWrite?: UiPermission
    geolocation?: UiPermission
    microphone?: UiPermission
  }
  prefersBorder?: boolean
  /** A tool's setting, not a page's: it goes in the tool's `_meta.ui`. */
  resourceUri?: never
  /** A tool's setting, not a page's. */
  visibility?: never
}

/** A resource's `_meta`, as it goes out in `resources/list` and on each `resources/read` item. */
export type ResourceMeta = { [key: string]: unknown; ui?: UiResourceMeta }

export type Tool<T extends SessionAuth = SessionAuth, P extends SchemaParams = SchemaParams> = {
  _meta?: { [key: string]: unknown; ui?: ToolUiMeta }
  annotations?: ToolAnnotations
  canAccess?: (auth: T) => boolean
  description?: string
  execute: (args: InferSchemaOutput<P>, context: Context<T>) => Promise<Content | ContentResult | string | void>
  name: string
  outputSchema?: SchemaParams
  parameters?: P
  /**
   * The scopes a call needs. Unlike `canAccess`, which hides a tool, this keeps it listed: a
   * signed-in session without them gets a 403 with `error="insufficient_scope"`, which tells the
   * client to sign in again with more. On stdio, with no HTTP status to send, it gets a tool error.
   * Compare with `session.scopes` as they arrive: the provider's spelling, and case-sensitive.
   */
  requiredScopes?: ReadonlyArray<string>
  timeoutMs?: number
}

// ── Resource ──────────────────────────────────────────────────────────

export type Completion = { hasMore?: boolean; total?: number; values: ReadonlyArray<string> }

export type ResourceResult =
  | { _meta?: ResourceMeta; blob: string; mimeType?: string; uri?: string }
  | { _meta?: ResourceMeta; mimeType?: string; text: string; uri?: string }

export type Resource<T extends SessionAuth = SessionAuth> = {
  /** Sent in `resources/list`. A `_meta` on a result `load` returns goes on that item of `resources/read`. */
  _meta?: ResourceMeta
  complete?: (name: string, value: string, auth?: T) => Promise<Completion>
  description?: string
  load: (auth?: T) => Promise<ResourceResult | ReadonlyArray<ResourceResult>>
  mimeType?: string
  name: string
  uri: string
}

export type ResourceTemplateArgument<T extends SessionAuth = SessionAuth> = Readonly<{
  complete?: (value: string, auth?: T) => Promise<Completion>
  description?: string
  name: string
  required?: boolean
}>

/**
 * A family of resources addressed by an RFC 6570 URI template, e.g. `docs://{path}`.
 * `load` receives the variables matched from the requested URI.
 */
export type ResourceTemplate<T extends SessionAuth = SessionAuth> = {
  /** Sent in `resources/templates/list`. */
  _meta?: ResourceMeta
  arguments: ReadonlyArray<ResourceTemplateArgument<T>>
  complete?: (name: string, value: string, auth?: T) => Promise<Completion>
  description?: string
  load: (args: Record<string, string>, auth?: T) => Promise<ResourceResult | ReadonlyArray<ResourceResult>>
  mimeType?: string
  name: string
  uriTemplate: string
}

// ── Prompt ─────────────────────────────────────────────────────────────

export type PromptArgument<T extends SessionAuth = SessionAuth> = Readonly<{
  complete?: (value: string, auth?: T) => Promise<Completion>
  description?: string
  enum?: ReadonlyArray<string>
  name: string
  required?: boolean
}>

/** A prompt's messages, or a string sent as one user message. A `description` here wins over the prompt's own. */
export type PromptResult = { description?: string; messages: ReadonlyArray<unknown> } | string

export type Prompt<
  T extends SessionAuth = SessionAuth,
  Args extends ReadonlyArray<PromptArgument<T>> = ReadonlyArray<PromptArgument<T>>,
> = {
  arguments?: Args
  complete?: (name: string, value: string, auth?: T) => Promise<Completion>
  description?: string
  load: (args: Record<string, string | undefined>, auth?: T) => Promise<PromptResult>
  name: string
}

// ── Server Status ─────────────────────────────────────────────────────

export type ServerStatus = "error" | "running" | "stopped"

// ── UserError ─────────────────────────────────────────────────────────

/**
 * How a failure is labelled. `execution` is a tool reporting that the operation it ran failed
 * (a `UserError` with no category of its own); `validation` is input a schema refused.
 */
export type ErrorCategory = "validation" | "execution" | "timeout" | "gateway" | "internal" | "auth" | "not_found"

/** What a tool can add to a failure it reports with `UserError`. */
export type UserErrorOptions = {
  /** The label the client and telemetry see. Defaults to `"execution"`: the tool ran, and what it ran failed. */
  readonly category?: ErrorCategory
  /** Hints for the caller. Defaults to the category's own (`"execution"` has none); `[]` sends none. */
  readonly suggestions?: ReadonlyArray<string>
}

/** A failure the tool reports to the client, with its message shown as is. */
export class UserError extends Error {
  readonly category: ErrorCategory | undefined
  readonly suggestions: ReadonlyArray<string> | undefined

  constructor(message: string, options: UserErrorOptions = {}) {
    super(message)
    this.name = "UserError"
    this.category = options.category
    this.suggestions = options.suggestions
  }
}
