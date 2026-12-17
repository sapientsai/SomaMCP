// somamcp/oauth split over two Workers with no nodejs_compat: a sign-in server, and an MCP server on
// another host that trusts it through a service binding (resource-server-worker.ts). The client starts
// with the MCP server's URL alone, and finds its way from there as claude.ai does.
import { createHash, randomBytes } from "node:crypto"

import { convertV4MiniflareOptions, Miniflare } from "miniflare"
import { afterAll, beforeAll, describe, expect, it } from "vitest"

import { connectModern, type Fetchable, withHeader } from "../backend/sdk-clients.js"
import { bundleWorker } from "./harness.js"

const CALLBACK = "https://claude.ai/api/mcp/auth_callback"
const NOTES = "https://notes.test/mcp"
const CALENDAR = "https://calendar.test/mcp"

let mf: Miniflare

beforeAll(async () => {
  const script = await bundleWorker("./resource-server-worker.ts")
  const worker = (name: string) => ({
    compatibilityDate: "2026-07-01",
    compatibilityFlags: [],
    modules: true,
    name,
    script,
    // Only the MCP Worker is given the binding.
    ...(name === "mcp" ? { serviceBindings: { AUTH: { entrypoint: "Tokens", name: "auth" } } } : {}),
  })
  mf = new Miniflare(convertV4MiniflareOptions({ workers: [worker("auth"), worker("mcp")] }))
  await mf.ready
}, 120_000)

afterAll(async () => {
  await mf?.dispose()
})

/** Each host is served by its own Worker, as DNS would have it. */
const send = async (url: string, init: RequestInit = {}): Promise<Response> => {
  const name = new URL(url).host === "auth.test" ? "auth" : "mcp"
  const worker = (await mf.getWorker(name)) as unknown as { fetch: (url: string, init: unknown) => Promise<Response> }
  return worker.fetch(url, { ...init, redirect: "manual" })
}

const fetchable: Fetchable = {
  fetch: async (request) => {
    const body = request.method === "GET" || request.method === "HEAD" ? undefined : await request.arrayBuffer()
    const res = await send(request.url, { body, headers: Object.fromEntries(request.headers), method: request.method })
    return new Response(res.body, { headers: Object.fromEntries(res.headers), status: res.status })
  },
}

const post = (url: string, token: string): Promise<Response> =>
  send(url, {
    body: JSON.stringify({ id: 1, jsonrpc: "2.0", method: "tools/list" }),
    headers: {
      accept: "application/json, text/event-stream",
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
    },
    method: "POST",
  })

const locationOf = (res: Response): URL => new URL(res.headers.get("location") ?? "about:blank")

/** From an MCP server's URL to a token for it, following only what each answer names. */
const signInTo = async (mcp: string): Promise<string> => {
  const challenge = (await send(mcp, { method: "POST" })).headers.get("www-authenticate") ?? ""
  const metadataUrl = /resource_metadata="([^"]+)"/.exec(challenge)?.[1] ?? ""
  const metadata = (await (await send(metadataUrl)).json()) as { authorization_servers: string[]; resource: string }
  const issuer = metadata.authorization_servers[0] ?? ""
  const server = (await (await send(`${issuer}/.well-known/oauth-authorization-server`)).json()) as Record<
    string,
    string
  >
  const { client_id } = (await (
    await send(server.registration_endpoint ?? "", {
      body: JSON.stringify({ redirect_uris: [CALLBACK] }),
      headers: { "content-type": "application/json" },
      method: "POST",
    })
  ).json()) as { client_id: string }
  const verifier = randomBytes(32).toString("base64url")
  const provider = locationOf(
    await send(
      `${server.authorization_endpoint ?? ""}?${new URLSearchParams({
        client_id,
        code_challenge: createHash("sha256").update(verifier).digest("base64url"),
        code_challenge_method: "S256",
        redirect_uri: CALLBACK,
        resource: metadata.resource,
        response_type: "code",
      })}`,
    ),
  )
  const back = locationOf(
    await send(`${issuer}/oauth/callback?code=c&state=${provider.searchParams.get("state") ?? ""}`),
  )
  const issued = await send(server.token_endpoint ?? "", {
    body: new URLSearchParams({
      client_id,
      code: back.searchParams.get("code") ?? "",
      code_verifier: verifier,
      grant_type: "authorization_code",
      resource: metadata.resource,
    }).toString(),
    headers: { "content-type": "application/x-www-form-urlencoded" },
    method: "POST",
  })
  return ((await issued.json()) as { access_token: string }).access_token
}

const whoami = async (mcp: string, token: string): Promise<string> => {
  const client = await connectModern(withHeader(fetchable, "authorization", `Bearer ${token}`), new URL(mcp))
  const result = (await client.callTool({ arguments: {}, name: "whoami" })) as { content: Array<{ text?: string }> }
  return result.content[0]?.text ?? ""
}

describe("an MCP server that trusts a sign-in server on another host, in workerd", () => {
  it("signs in from the MCP server's URL alone, and calls a tool with what the sign-in server vouches for", async () => {
    expect(await whoami(NOTES, await signInTo(NOTES))).toBe("avery with vendor-avery")
  })

  it("refuses a token issued for another server, in both directions", async () => {
    const [notes, calendar] = [await signInTo(NOTES), await signInTo(CALENDAR)]
    expect((await post(NOTES, calendar)).status).toBe(401)
    expect((await post(CALENDAR, notes)).status).toBe(401)
    expect(await whoami(CALENDAR, calendar)).toBe("avery with vendor-avery")
  })

  it("refuses a token nobody issued, though it names this server", async () => {
    const claims = { aud: NOTES, exp: 4_102_444_800, iss: "https://auth.test", jti: "x", sub: "avery" }
    const forged = [{ alg: "HS256", typ: "JWT" }, claims]
      .map((part) => Buffer.from(JSON.stringify(part)).toString("base64url"))
      .concat("c2ln")
      .join(".")
    expect((await post(NOTES, forged)).status).toBe(401)
  })

  it("stops a session on its next call once the sign-in server revokes or suspends the account", async () => {
    const first = await signInTo(NOTES)
    expect((await post(NOTES, first)).status).toBe(200)
    await send("https://operator.test/revoke?sub=avery")
    expect((await post(NOTES, first)).status).toBe(401)
    // Revoking ends the sign-ins so far; a new one works, until the account is suspended.
    await new Promise((done) => setTimeout(done, 5))
    const second = await signInTo(NOTES)
    expect((await post(NOTES, second)).status).toBe(200)
    await send("https://operator.test/suspend?sub=avery")
    expect((await post(NOTES, second)).status).toBe(401)
  })
})
