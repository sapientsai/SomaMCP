// MCP Apps: what goes out on the wire, read from the HTTP response on both protocol revisions,
// so a field the SDK dropped would fail here and not only in a client.
import { describe, expect, it } from "vitest"

import { createServer, createUiResource, MCP_APP_MIME_TYPE } from "../../src/index.js"
import { rawRequest } from "../backend/sdk-clients.js"

type Rpc = { error?: unknown; result?: Record<string, unknown> }

const readRpc = async (res: Response): Promise<Rpc> => {
  const body = await res.text()
  if (!(res.headers.get("content-type") ?? "").includes("text/event-stream")) return JSON.parse(body) as Rpc
  const data = body
    .split("\n")
    .filter((line) => line.startsWith("data:"))
    .map((line) => line.slice(5).trim())
    .filter((line) => line !== "")
  return JSON.parse(data[data.length - 1] ?? "{}") as Rpc
}

const PAGE_HTML = "<!doctype html><html><body><p>dashboard</p></body></html>"
const UI = {
  csp: { connectDomains: ["https://api.example.com"], resourceDomains: ["https://unpkg.com"] },
  permissions: { clipboardWrite: {} },
  prefersBorder: true,
  someDraftField: { kept: true },
}

const makeServer = () => {
  const server = createServer({ enableIntrospection: false, name: "apps", version: "1.0.0" })
  const page = createUiResource({
    description: "The dashboard",
    html: PAGE_HTML,
    name: "Dashboard",
    ui: UI,
    uri: "ui://apps/dashboard",
  })
  server.addResource(page)
  server.addResource({
    load: async () => ({ text: "plain" }),
    mimeType: "text/plain",
    name: "Plain",
    uri: "file:///plain.txt",
  })
  server.addResourceTemplate({
    _meta: { ui: { prefersBorder: false } },
    arguments: [{ name: "id" }],
    load: async ({ id }) => ({
      _meta: { ui: { prefersBorder: false } },
      mimeType: MCP_APP_MIME_TYPE,
      text: `<p>${id ?? ""}</p>`,
    }),
    mimeType: MCP_APP_MIME_TYPE,
    name: "Item page",
    uriTemplate: "ui://apps/item/{id}",
  })
  server.addTool({ _meta: { ui: { resourceUri: page.uri } }, execute: async () => "shown", name: "show_dashboard" })
  server.addTool({ _meta: { "ui/resourceUri": page.uri }, execute: async () => "old", name: "legacy_dashboard" })
  server.addTool({
    _meta: { "ui/resourceUri": "ui://apps/other", ui: { resourceUri: page.uri } },
    execute: async () => "both",
    name: "both_keys",
  })
  server.addTool({
    _meta: { ui: { resourceUri: page.uri, visibility: ["app"] } },
    execute: async () => "refreshed",
    name: "refresh_dashboard",
  })
  server.addTool({ execute: async () => "plain", name: "plain_tool" })
  return server
}

const ERAS = [
  ["2026-07-28", true],
  ["2025", false],
] as const

describe.each(ERAS)("MCP Apps on the wire (%s)", (_era, modern) => {
  const call = async (method: string, params: Record<string, unknown> = {}): Promise<Record<string, unknown>> => {
    // 2026-07-28 routes resources/read by the URI in the mcp-name header.
    const headers: Record<string, string> = modern && typeof params.uri === "string" ? { "mcp-name": params.uri } : {}
    const rpc = await readRpc(await makeServer().fetch(rawRequest(method, params, { headers, modern })))
    expect(rpc.error).toBeUndefined()
    return rpc.result ?? {}
  }

  const toolsByName = async (): Promise<Record<string, Record<string, unknown>>> => {
    const { tools } = (await call("tools/list")) as { tools: ReadonlyArray<{ name: string }> }
    return Object.fromEntries(tools.map((tool) => [tool.name, tool]))
  }

  it("sends the page's MIME type and _meta.ui in resources/list, and leaves other resources as they were", async () => {
    const { resources } = (await call("resources/list")) as { resources: ReadonlyArray<Record<string, unknown>> }
    expect(resources.find((r) => r.uri === "ui://apps/dashboard")).toEqual({
      _meta: { ui: UI },
      description: "The dashboard",
      mimeType: MCP_APP_MIME_TYPE,
      name: "Dashboard",
      uri: "ui://apps/dashboard",
    })
    const plain = resources.find((r) => r.uri === "file:///plain.txt")
    expect(plain).toEqual({ mimeType: "text/plain", name: "Plain", uri: "file:///plain.txt" })
    expect(plain).not.toHaveProperty("_meta")
  })

  it("sends _meta.ui on the resources/read item, with the HTML", async () => {
    const { contents } = (await call("resources/read", { uri: "ui://apps/dashboard" })) as {
      contents: ReadonlyArray<Record<string, unknown>>
    }
    expect(contents).toEqual([
      { _meta: { ui: UI }, mimeType: MCP_APP_MIME_TYPE, text: PAGE_HTML, uri: "ui://apps/dashboard" },
    ])
  })

  it("leaves _meta off a plain resource's read item", async () => {
    const { contents } = (await call("resources/read", { uri: "file:///plain.txt" })) as {
      contents: ReadonlyArray<Record<string, unknown>>
    }
    expect(contents).toEqual([{ mimeType: "text/plain", text: "plain", uri: "file:///plain.txt" }])
  })

  it("sends a template's _meta in resources/templates/list and on what it reads", async () => {
    const { resourceTemplates } = (await call("resources/templates/list")) as {
      resourceTemplates: ReadonlyArray<Record<string, unknown>>
    }
    expect(resourceTemplates[0]).toMatchObject({
      _meta: { ui: { prefersBorder: false } },
      uriTemplate: "ui://apps/item/{id}",
    })
    const { contents } = (await call("resources/read", { uri: "ui://apps/item/42" })) as {
      contents: ReadonlyArray<Record<string, unknown>>
    }
    expect(contents[0]).toMatchObject({ _meta: { ui: { prefersBorder: false } }, text: "<p>42</p>" })
  })

  it("sends ui.resourceUri and the legacy flat key, each filled from the other", async () => {
    const tools = await toolsByName()
    expect(tools.show_dashboard?._meta).toEqual({
      "ui/resourceUri": "ui://apps/dashboard",
      ui: { resourceUri: "ui://apps/dashboard" },
    })
    expect(tools.legacy_dashboard?._meta).toEqual({
      "ui/resourceUri": "ui://apps/dashboard",
      ui: { resourceUri: "ui://apps/dashboard" },
    })
  })

  it("sends a tool that sets both keys as written", async () => {
    expect((await toolsByName()).both_keys?._meta).toEqual({
      "ui/resourceUri": "ui://apps/other",
      ui: { resourceUri: "ui://apps/dashboard" },
    })
  })

  it("still lists an app-only tool, because the client does the hiding", async () => {
    expect((await toolsByName()).refresh_dashboard?._meta).toMatchObject({ ui: { visibility: ["app"] } })
  })

  it("adds no _meta to a tool without one", async () => {
    expect(await toolsByName()).toHaveProperty("plain_tool")
    expect((await toolsByName()).plain_tool).not.toHaveProperty("_meta")
  })
})

describe("createUiResource", () => {
  it("refuses a URI that is not ui://", () => {
    expect(() => createUiResource({ html: "", name: "x", uri: "https://example.com/page" })).toThrow("ui://")
  })

  it("renders html from a function, given the session", async () => {
    const page = createUiResource<{ user: string }>({
      html: (auth) => `<p>${auth?.user ?? "nobody"}</p>`,
      name: "Mine",
      uri: "ui://apps/mine",
    })
    expect(await page.load({ user: "alice" })).toEqual({
      mimeType: MCP_APP_MIME_TYPE,
      text: "<p>alice</p>",
      uri: "ui://apps/mine",
    })
  })

  it("sets no _meta when no ui settings are given", () => {
    const page = createUiResource({ html: "<p></p>", name: "Bare", uri: "ui://apps/bare" })
    expect(page).not.toHaveProperty("_meta")
    expect(page.mimeType).toBe("text/html;profile=mcp-app")
  })
})

// The time-server example's page, checked here because CI does not build the examples.
describe("the time-server example's clock page", () => {
  it("loads the App client from the pinned origin that its csp allows, and never writes results as markup", async () => {
    const { CLOCK_HTML, EXT_APPS_CDN, EXT_APPS_VERSION } = await import("../../examples/time-server/src/clock.js")
    expect(CLOCK_HTML).toContain(`${EXT_APPS_CDN}/@modelcontextprotocol/ext-apps@${EXT_APPS_VERSION}/app-with-deps`)
    expect(EXT_APPS_VERSION).toMatch(/^\d+\.\d+\.\d+$/)
    expect(CLOCK_HTML).not.toContain("innerHTML")
    expect(CLOCK_HTML).toContain("textContent")
    expect(CLOCK_HTML.startsWith("<!doctype html>")).toBe(true)
  })
})
