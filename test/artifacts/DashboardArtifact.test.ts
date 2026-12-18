import { Hono } from "hono"
import { describe, expect, it } from "vitest"

import { registerArtifacts } from "../../src/artifacts/ArtifactManager.js"
import { createDashboardArtifact } from "../../src/artifacts/DashboardArtifact.js"
import type { GatewayInfo } from "../../src/gateway/types.js"
import { createServer } from "../../src/index.js"
import type { ServerCapabilities, ServerHealth } from "../../src/types.js"

// Markup that would run, or break out of an attribute, if it reached the page unescaped.
const evil = (field: string): string => `<script>alert("${field}")</script><img src=x onerror='${field}'>`
const escaped = (field: string): string =>
  `&lt;script&gt;alert(&quot;${field}&quot;)&lt;/script&gt;&lt;img src=x onerror=&#39;${field}&#39;&gt;`

const health = {
  activeSessions: 0,
  gateways: { connected: 0, total: 1 },
  name: evil("server"),
  startedAt: 0,
  status: evil("status"),
  uptime: 0,
} as unknown as ServerHealth

const capabilities: ServerCapabilities = {
  prompts: [{ description: evil("prompt-desc"), name: evil("prompt-name") }],
  resources: [{ name: evil("resource-name"), uri: evil("resource-uri") }],
  tools: [{ description: evil("tool-desc"), name: evil("tool-name") }],
}

const connections = [
  {
    id: "g1",
    name: evil("gateway-name"),
    remoteTools: [],
    status: evil("gateway-status"),
    url: evil("gateway-url"),
  },
] as unknown as ReadonlyArray<GatewayInfo>

const FIELDS = [
  "server",
  "status",
  "prompt-desc",
  "prompt-name",
  "resource-name",
  "resource-uri",
  "tool-desc",
  "tool-name",
  "gateway-name",
  "gateway-status",
  "gateway-url",
]

const fetchDashboard = async (): Promise<Response> => {
  const app = new Hono()
  registerArtifacts(
    app,
    [
      createDashboardArtifact(
        () => health,
        () => capabilities,
        () => connections,
      ),
    ],
    async () => ({ user: "alice" }),
  )
  return app.request("/dashboard")
}

describe("DashboardArtifact", () => {
  it("escapes every name, description, URI and status it shows", async () => {
    const res = await fetchDashboard()
    expect(res.status).toBe(200)
    const html = await res.text()

    expect(html).not.toContain("<script")
    expect(html).not.toContain("<img")
    expect(html).not.toContain("onerror='")
    FIELDS.forEach((field) => {
      expect(html, field).toContain(escaped(field))
    })
  })

  it("sends headers that forbid scripts and framing", async () => {
    const res = await fetchDashboard()
    expect(res.headers.get("content-type")).toBe("text/html; charset=utf-8")
    expect(res.headers.get("content-security-policy")).toContain("default-src 'none'")
    expect(res.headers.get("content-security-policy")).not.toContain("script-src")
    expect(res.headers.get("content-security-policy")).toContain("frame-ancestors 'none'")
    expect(res.headers.get("x-content-type-options")).toBe("nosniff")
    expect(res.headers.get("cache-control")).toBe("no-store")
  })

  it("escapes what tools, resources and prompts registered on a server say", async () => {
    const server = createServer({
      authenticate: async () => ({ user: "alice" }),
      enableIntrospection: false,
      name: evil("server"),
      version: "1.0.0",
    })
    server.addTool({ description: evil("tool-desc"), execute: async () => "ok", name: "plain_tool" })
    server.addResource({ load: async () => ({ text: "x" }), name: evil("resource-name"), uri: "file:///a?b=<i>" })
    server.addPrompt({ description: evil("prompt-desc"), load: async () => ({ messages: [] }), name: "plain_prompt" })

    const res = await server.getApp().request("/dashboard")
    expect(res.status).toBe(200)
    const html = await res.text()
    expect(html).not.toContain("<script")
    expect(html).not.toContain("<img")
    expect(html).not.toContain("<i>")
    ;["server", "tool-desc", "resource-name", "prompt-desc"].forEach((field) => {
      expect(html, field).toContain(escaped(field))
    })
    expect(html).toContain("file:///a?b=&lt;i&gt;")
  })
})
