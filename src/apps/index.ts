// MCP Apps (the `io.modelcontextprotocol/ui` extension): pages a client draws inside the
// conversation. A tool names its page in `_meta.ui.resourceUri`; the page is a `ui://`
// resource of type `text/html;profile=mcp-app`. The page reaches the server only through the
// client, over the user's own MCP session, so it needs no sign-in of its own.
import { Option } from "functype"

import type { Resource, SessionAuth, Tool, UiResourceMeta } from "../types/core.js"

/** The MIME type a client looks for on an MCP App page. */
export const MCP_APP_MIME_TYPE = "text/html;profile=mcp-app"

/** The flat key that clients older than `_meta.ui` read. The extension's own helper writes both. */
const LEGACY_RESOURCE_URI_KEY = "ui/resourceUri"

type ToolMeta = NonNullable<Tool["_meta"]>

const nonEmpty = (value: unknown): Option<string> =>
  typeof value === "string" && value !== "" ? Option(value) : Option.none()

/**
 * A tool's `_meta` as it goes out in `tools/list`, so a client that reads either key finds the page.
 * A key is set when it holds a non-empty string; for the flat key, `undefined`, `null` and `""` are unset.
 * - only `ui.resourceUri` set: the flat key gets the same URI
 * - only the flat key set: `ui.resourceUri` gets it
 * - anything else is sent as written: neither set, both set, or a flat value such as `0`, `false`
 *   or `42` beside a URI
 *
 * `registerAppTool` in `@modelcontextprotocol/ext-apps` does the same for string values. It tests
 * truthiness instead, so it differs on values that aren't strings: it overwrites a flat `0` or
 * `false`, and copies a flat `42` into `ui.resourceUri`.
 */
export const withLegacyResourceUri = (meta: ToolMeta): ToolMeta => {
  const flat = meta[LEGACY_RESOURCE_URI_KEY]
  return nonEmpty(meta.ui?.resourceUri).fold(
    () =>
      nonEmpty(flat).fold(
        () => meta,
        (uri) => ({ ...meta, ui: { ...meta.ui, resourceUri: uri } }),
      ),
    (uri) => (flat === undefined || flat === null || flat === "" ? { ...meta, [LEGACY_RESOURCE_URI_KEY]: uri } : meta),
  )
}

export type UiResourceConfig<T extends SessionAuth = SessionAuth> = {
  description?: string
  /** One HTML document, with its scripts and styles inline or on origins listed in `ui.csp`. */
  html: string | ((auth?: T) => Promise<string> | string)
  name: string
  /** Sent both in `resources/list` and on the `resources/read` item, because clients may read either. */
  ui?: UiResourceMeta
  /** `ui://` and a name, with no whitespace. A tool names it in `_meta.ui.resourceUri`. */
  uri: string
}

/**
 * A page for a tool's result, to register with `server.addResource`. Link a tool to it with
 * `_meta: { ui: { resourceUri: page.uri } }`, and have the tool still return text, for clients
 * that show no pages.
 *
 * @interop Throws when the URI is not `ui://` followed by a name with no whitespace: the extension requires the scheme,
 * and a factory has no other way to report a bad config.
 */
export const createUiResource = <T extends SessionAuth = SessionAuth>(config: UiResourceConfig<T>): Resource<T> => {
  if (!/^ui:\/\/[^\s/?#]\S*$/.test(config.uri))
    throw new Error(
      `[somamcp] an MCP App page needs a ui:// URI with a name after it and no spaces, such as ui://my-server/dashboard; got "${config.uri}".`,
    )
  const meta = Option(config.ui).fold(
    () => ({}),
    (ui) => ({ _meta: { ui } }),
  )
  const { html } = config
  return {
    ...meta,
    ...(config.description === undefined ? {} : { description: config.description }),
    load: async (auth) => ({
      ...meta,
      mimeType: MCP_APP_MIME_TYPE,
      text: typeof html === "string" ? html : await html(auth),
      uri: config.uri,
    }),
    mimeType: MCP_APP_MIME_TYPE,
    name: config.name,
    uri: config.uri,
  }
}
