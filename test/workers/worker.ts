// A Worker built from the main entry, for workerd.test.ts. It touches what a real
// server does on Workers: auth, schemas, content helpers, errors, resources, an
// MCP App page, a page link, the info tool, and the health route.
import type { ExecutionContext } from "hono"
import { z } from "zod"

import {
  createPageAccess,
  createServer,
  createUiResource,
  getRequestHeader,
  imageContent,
  UserError,
} from "../../src/index.js"
import { createMemoryStore } from "../../src/oauth/stores/memory.js"

const server = createServer<{ user: string }>({
  authenticate: (request) =>
    getRequestHeader(request, "x-api-key") === "k" ? Promise.resolve({ user: "u" }) : Promise.reject(new Error("no")),
  enableDashboard: false,
  // A function of the session, resolved asynchronously, as a multi-tenant server would.
  instructions: (session) => Promise.resolve(`Instructions for ${session?.user ?? "nobody"}.`),
  name: "worker",
  version: "1.0.0",
})

server.addTool({
  description: "Echo",
  execute: async ({ text }) => `echo: ${text}`,
  name: "echo",
  parameters: z.object({ text: z.string() }),
})

server.addTool({
  description: "Text and an inline image, encoded without Buffer",
  execute: async () => ({
    content: [{ text: "pixel", type: "text" as const }, await imageContent({ buffer: new Uint8Array([1, 2, 3]) })],
  }),
  name: "pixel",
})

server.addTool({
  description: "Always fails",
  execute: () => Promise.reject(new UserError("nope")),
  name: "fail",
})

server.addTool({
  description: "The trace context the client sent",
  execute: async (_args, context) => JSON.stringify(context.trace ?? null),
  name: "trace",
})

server.addTool({
  description: "Who am I",
  execute: async (_args, context) => `user: ${context.session?.user ?? "none"}`,
  name: "whoami",
})

server.addTool({
  description: "Needs a scope this session lacks, so every POST reads a clone of the body first",
  execute: async () => "sent",
  name: "send-mail",
  requiredScopes: ["Mail.Send"],
})

server.addResource({
  load: async () => ({ text: "hello from workerd" }),
  mimeType: "text/plain",
  name: "memo",
  uri: "memo://a",
})

// An MCP App page, rendered per session, and the tool that shows it.
const board = createUiResource<{ user: string }>({
  html: (session) => `<!doctype html><p>board for ${session?.user ?? "nobody"}</p>`,
  name: "Board",
  ui: { csp: { resourceDomains: ["https://unpkg.com"] }, prefersBorder: true },
  uri: "ui://worker/board",
})
server.addResource(board)
server.addTool({ _meta: { ui: { resourceUri: board.uri } }, execute: async () => "board shown", name: "show-board" })

// A browser page behind page links. Made at module scope, which workerd allows only because
// neither the access nor the memory store makes a random value or starts a timer until a request.
const pages = createPageAccess<{ user: string }>({ baseUrl: "http://w", path: "/pages", store: createMemoryStore() })
server.addTool({
  execute: async (_args, context) => pages.link({ user: context.session?.user ?? "nobody" }),
  name: "open-pages",
})
server.addRoute({
  handler: (c) => c.json(pages.viewer(c).orUndefined() ?? null),
  method: "GET",
  path: "/pages",
  protected: pages,
})

export default {
  fetch: (request: Request, env: object, ctx: ExecutionContext): Promise<Response> => server.fetch(request, env, ctx),
}
