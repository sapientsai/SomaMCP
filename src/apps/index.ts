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

/**
 * A tool's `_meta` as it goes out in `tools/list`: `ui.resourceUri` and the legacy flat key each
 * filled from the other when only one is set, as `registerAppTool` in `@modelcontextprotocol/ext-apps`
 * does, so a client that reads either finds the page. A `_meta` with neither, or both, is sent as written.
 */
export const withLegacyResourceUri = (meta: ToolMeta): ToolMeta => {
  const flat = meta[LEGACY_RESOURCE_URI_KEY]
  const legacy: Option<string> = typeof flat === "string" ? Option(flat) : Option.none()
  return Option(meta.ui?.resourceUri).fold(
    () =>
      legacy.fold(
        () => meta,
        (uri) => ({ ...meta, ui: { ...meta.ui, resourceUri: uri } }),
      ),
    (uri) =>
      legacy.fold(
        () => ({ ...meta, [LEGACY_RESOURCE_URI_KEY]: uri }),
        () => meta,
      ),
  )
}

export type UiResourceConfig<T extends SessionAuth = SessionAuth> = {
  description?: string
  /** One HTML document, with its scripts and styles inline or on origins listed in `ui.csp`. */
  html: string | ((auth?: T) => Promise<string> | string)
  name: string
  /** Sent both in `resources/list` and on the `resources/read` item, because clients may read either. */
  ui?: UiResourceMeta
  /** Must start with `ui://`. A tool names it in `_meta.ui.resourceUri`. */
  uri: string
}

/**
 * A page for a tool's result, to register with `server.addResource`. Link a tool to it with
 * `_meta: { ui: { resourceUri: page.uri } }`, and have the tool still return text, for clients
 * that show no pages.
 *
 * @interop Throws when the URI does not start with `ui://`: the extension requires the scheme,
 * and a factory has no other way to report a bad config.
 */
export const createUiResource = <T extends SessionAuth = SessionAuth>(config: UiResourceConfig<T>): Resource<T> => {
  if (!config.uri.startsWith("ui://"))
    throw new Error(
      `[somamcp] an MCP App page needs a ui:// URI, such as ui://my-server/dashboard; got "${config.uri}".`,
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
