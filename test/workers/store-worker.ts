// A Worker with the OAuth server on the Durable Object store, for durable-store.test.ts. The
// provider and store are built at module scope, as a real Worker does. Host store.test runs
// raw store operations, so the test can check the store itself.
import { env } from "cloudflare:workers"
import type { ExecutionContext } from "hono"
import { z } from "zod"

import { createDurableObjectStore, type OAuthStoreNamespace, OAuthStoreObject } from "../../src/cloudflare/index.js"
import { createServer } from "../../src/index.js"
import { createOAuthProxyProvider } from "../../src/oauth/index.js"

/** The store's object, plus a row count so the test can see what a sweep removed. */
export class TestStoreObject extends OAuthStoreObject {
  rows(): number {
    return Number(this.ctx.storage.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM records").toArray()[0]?.n ?? 0)
  }

  /** A row already expired, with no alarm set: what a late alarm leaves for a read to find. */
  async plantExpired(key: string): Promise<void> {
    this.ctx.storage.sql.exec(
      "INSERT OR REPLACE INTO records (key, value, expires) VALUES (?, ?, ?)",
      key,
      '"stale"',
      1,
    )
    await this.ctx.storage.deleteAlarm()
  }

  /** Makes `setAlarm` fail until it is called again with false. */
  async breakAlarm(broken: boolean): Promise<void> {
    const { storage } = this.ctx
    if (!broken) return void Reflect.deleteProperty(storage, "setAlarm")
    await storage.deleteAlarm()
    Object.defineProperty(storage, "setAlarm", {
      configurable: true,
      value: () => Promise.reject(new Error("no alarm")),
    })
  }
}

const namespace = env.OAUTH_STORE as OAuthStoreNamespace

const store = createDurableObjectStore({ namespace })
const sharded = createDurableObjectStore({ name: "sharded", namespace, shards: 4 })

/** How long the provider takes to answer a refresh; the test sets it to hang up partway. */
let refreshDelayMs = 0

const upstream = async (_url: string, init: RequestInit): Promise<Response> => {
  const refreshed = new URLSearchParams(String(init.body)).get("grant_type") === "refresh_token"
  if (refreshed && refreshDelayMs > 0) await new Promise((done) => setTimeout(done, refreshDelayMs))
  return Response.json({
    access_token: refreshed ? "upstream-2" : "upstream-1",
    expires_in: 3600,
    refresh_token: refreshed ? "upstream-refresh-2" : "upstream-refresh-1",
    token_type: "Bearer",
  })
}

const server = createServer({
  auth: createOAuthProxyProvider({
    allowedRedirectUriPatterns: ["https://claude.ai/*"],
    baseUrl: "https://mcp.test",
    encryptionKey: "an-encryption-key-of-32-characters!",
    fetch: upstream,
    jwtSigningKey: "a-signing-key-of-at-least-32-characters",
    logger: { error: () => {}, warn: () => {} },
    scopes: ["offline_access", "User.Read"],
    store,
    upstream: {
      authorizationEndpoint: "https://login.example/authorize",
      clientId: "upstream-client",
      clientSecret: "upstream-secret",
      name: "Example",
      tokenEndpoint: "https://login.example/token",
    },
  }),
  enableDashboard: false,
  name: "store-worker",
  version: "1.0.0",
})

server.addTool({
  execute: async (_args, context) => `upstream: ${context.session?.accessToken ?? "none"}`,
  name: "whoami",
  parameters: z.object({}),
})

type Op = { op: string; key?: string; value?: unknown; ttl?: number; sharded?: boolean; count?: number }

type TestStub = {
  breakAlarm: (broken: boolean) => Promise<void>
  plantExpired: (key: string) => Promise<void>
  rows: () => Promise<number>
}
const testObject = (): TestStub =>
  namespace.get(namespace.idFromName("somamcp-oauth/0") as never) as unknown as TestStub

const runOp = async ({ op, key = "", value, ttl, sharded: useShards, count = 1 }: Op): Promise<unknown> => {
  const target = useShards ? sharded : store
  switch (op) {
    case "breakAlarm":
      return testObject().breakAlarm(value === true)
    case "save":
      return target.save(key, value, ttl)
    case "get":
      return target.get(key)
    case "take":
      return target.take(key)
    case "delete":
      return target.delete(key)
    case "cleanup":
      return target.cleanup()
    // Every take at once from one invocation, so a non-atomic take has calls to interleave.
    case "takeMany":
      return Promise.all(Array.from({ length: count }, () => target.take(key)))
    case "add":
      return target.add?.(key, value, ttl)
    case "addMany":
      return Promise.all(Array.from({ length: count }, (_, i) => target.add?.(key, i, ttl)))
    case "rows":
      return testObject().rows()
    case "refreshDelay":
      refreshDelayMs = Number(value)
      return refreshDelayMs
    case "plantExpired":
      return testObject().plantExpired(key)
    default:
      throw new Error(`unknown op ${op}`)
  }
}

export { OAuthStoreObject }

export default {
  fetch: async (request: Request, workerEnv: object, ctx: ExecutionContext): Promise<Response> => {
    if (new URL(request.url).host !== "store.test") return server.fetch(request, workerEnv, ctx)
    const result = await runOp((await request.json()) as Op).catch((error: unknown) => ({ failed: String(error) }))
    return Response.json({ result: result ?? null })
  },
}
