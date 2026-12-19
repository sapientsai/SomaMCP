// somamcp/oauth inside workerd with no nodejs_compat: a full sign-in, as claude.ai runs it,
// against a Worker that builds its OAuth server at module scope (oauth-worker.ts).
import { createHash, randomBytes } from "node:crypto"

import type { Miniflare } from "miniflare"
import { afterAll, beforeAll, describe, expect, it } from "vitest"

import { connectModern, type Fetchable, withHeader } from "../backend/sdk-clients.js"
import { bundleWorker, startWorkerd, workerFetchable } from "./harness.js"

const BASE = "https://mcp.test"
const CALLBACK = "https://claude.ai/api/mcp/auth_callback"

let mf: Miniflare

beforeAll(async () => {
  mf = await startWorkerd(await bundleWorker("./oauth-worker.ts"))
}, 120_000)

afterAll(async () => {
  await mf?.dispose()
})

/** A request into the Worker, with redirects left for the test to read. */
const send = async (path: string, init: RequestInit = {}): Promise<Response> => {
  const response = await mf.dispatchFetch(`${BASE}${path}`, { ...init, redirect: "manual" } as never)
  return response as unknown as Response
}

const form = (fields: Record<string, string>, headers: Record<string, string> = {}): RequestInit => ({
  body: new URLSearchParams(fields).toString(),
  headers: { "content-type": "application/x-www-form-urlencoded", ...headers },
  method: "POST",
})

const locationOf = (response: Response): URL => new URL(response.headers.get("location") ?? "about:blank")

const mcpAs = (token: string): Fetchable => withHeader(workerFetchable(mf), "authorization", `Bearer ${token}`)

const whoami = async (token: string): Promise<string> => {
  const client = await connectModern(mcpAs(token), new URL(`${BASE}/mcp`))
  const result = (await client.callTool({ arguments: {}, name: "whoami" })) as { content: Array<{ text?: string }> }
  return result.content[0]?.text ?? ""
}

describe("somamcp/oauth in workerd (no nodejs_compat)", () => {
  it("answers an MCP call without a token with 401 and the resource metadata", async () => {
    const res = await send("/mcp", {
      body: JSON.stringify({ id: 1, jsonrpc: "2.0", method: "tools/list" }),
      headers: { "content-type": "application/json" },
      method: "POST",
    })
    expect(res.status).toBe(401)
    expect(res.headers.get("www-authenticate")).toContain("resource_metadata=")
  })

  it("signs in end to end, calls a tool with the upstream token, and refreshes once", async () => {
    // Register.
    const registered = await send("/oauth/register", {
      body: JSON.stringify({ client_name: "Claude", redirect_uris: [CALLBACK] }),
      headers: { "content-type": "application/json" },
      method: "POST",
    })
    expect(registered.status).toBe(201)
    const client = (await registered.json()) as { client_id: string; client_secret: string }

    // Authorize: the consent page.
    const verifier = randomBytes(32).toString("base64url")
    const challenge = createHash("sha256").update(verifier).digest("base64url")
    const page = await send(
      `/oauth/authorize?${new URLSearchParams({
        client_id: client.client_id,
        code_challenge: challenge,
        code_challenge_method: "S256",
        redirect_uri: CALLBACK,
        response_type: "code",
        state: "client-state",
      })}`,
    )
    expect(page.status).toBe(200)
    const html = await page.text()
    const action = new URL(/<form[^>]*action="([^"]+)"/.exec(html)?.[1] ?? "about:blank")
    const transaction = /name="transaction_id" value="([^"]+)"/.exec(html)?.[1] ?? ""

    // Consent: on to the provider, with the server's own PKCE challenge.
    const consent = await send(
      `${action.pathname}${action.search}`,
      form({ action: "approve", transaction_id: transaction }),
    )
    expect(consent.status).toBe(302)
    const provider = locationOf(consent)
    expect(provider.origin + provider.pathname).toBe("https://login.example/authorize")
    expect(provider.searchParams.get("code_challenge_method")).toBe("S256")

    // The provider's callback: back to the client with the server's code.
    const callback = await send(`/oauth/callback?code=provider-code&state=${provider.searchParams.get("state") ?? ""}`)
    expect(callback.status).toBe(302)
    const back = locationOf(callback)
    expect(back.origin + back.pathname).toBe(CALLBACK)
    expect(back.searchParams.get("state")).toBe("client-state")

    // Token.
    const basic = `Basic ${Buffer.from(`${client.client_id}:${client.client_secret}`).toString("base64")}`
    const issued = await send(
      "/oauth/token",
      form(
        { code: back.searchParams.get("code") ?? "", code_verifier: verifier, grant_type: "authorization_code" },
        { authorization: basic },
      ),
    )
    expect(issued.status).toBe(200)
    const first = (await issued.json()) as { access_token: string; refresh_token: string }

    // An MCP call sees the upstream token behind the server's own.
    expect(await whoami(first.access_token)).toBe("upstream: upstream-1")

    // Refresh.
    const refreshed = await send(
      "/oauth/token",
      form({ grant_type: "refresh_token", refresh_token: first.refresh_token }, { authorization: basic }),
    )
    expect(refreshed.status).toBe(200)
    const second = (await refreshed.json()) as { access_token: string }
    expect(await whoami(second.access_token)).toBe("upstream: upstream-2")

    // The used token again, within the minute: the same answer, not a new pair.
    const replayed = await send(
      "/oauth/token",
      form({ grant_type: "refresh_token", refresh_token: first.refresh_token }, { authorization: basic }),
    )
    expect(replayed.status).toBe(200)
    expect(await replayed.json()).toEqual(second)
  })

  it("binds a token to the resource it was asked for, and refuses it at another", async () => {
    const gateway = async (path: string, init: RequestInit = {}): Promise<Response> =>
      (await mf.dispatchFetch(`https://gateway.test${path}`, {
        ...init,
        redirect: "manual",
      } as never)) as unknown as Response
    const upstreamAt = async (token: string, resource: string): Promise<unknown> => {
      const res = await mf.dispatchFetch(`https://check.test/?${new URLSearchParams({ resource, token })}`)
      return ((await res.json()) as { upstream: unknown }).upstream
    }
    const [a, b] = ["https://a.test/mcp", "https://b.test/mcp"]

    const { client_id } = (await (
      await gateway("/oauth/register", {
        body: JSON.stringify({ redirect_uris: [CALLBACK] }),
        headers: { "content-type": "application/json" },
        method: "POST",
      })
    ).json()) as { client_id: string }
    const verifier = randomBytes(32).toString("base64url")
    const provider = locationOf(
      await gateway(
        `/oauth/authorize?${new URLSearchParams({
          client_id,
          code_challenge: createHash("sha256").update(verifier).digest("base64url"),
          code_challenge_method: "S256",
          redirect_uri: CALLBACK,
          resource: a,
          response_type: "code",
        })}`,
      ),
    )
    const back = locationOf(await gateway(`/oauth/callback?code=c&state=${provider.searchParams.get("state") ?? ""}`))
    const first = (await (
      await gateway(
        "/oauth/token",
        form({
          client_id,
          code: back.searchParams.get("code") ?? "",
          code_verifier: verifier,
          grant_type: "authorization_code",
          resource: a,
        }),
      )
    ).json()) as { access_token: string; refresh_token: string }
    expect(await upstreamAt(first.access_token, a)).toBe("upstream-1")
    expect(await upstreamAt(first.access_token, b)).toBeNull()

    const second = (await (
      await gateway(
        "/oauth/token",
        form({ client_id, grant_type: "refresh_token", refresh_token: first.refresh_token, resource: a }),
      )
    ).json()) as { access_token: string }
    expect(await upstreamAt(second.access_token, a)).toBe("upstream-2")
    expect(await upstreamAt(second.access_token, b)).toBeNull()
  })

  it("takes a client by its document, with no registration, and gives up on a host that never answers", async () => {
    const at = async (path: string, init: RequestInit = {}): Promise<Response> =>
      (await mf.dispatchFetch(`https://documents.test${path}`, { ...init, redirect: "manual" } as never)) as never
    const client_id = "https://claude.ai/oauth/mcp-oauth-client-metadata"
    const verifier = randomBytes(32).toString("base64url")
    const authorizeAs = (id: string) =>
      at(
        `/oauth/authorize?${new URLSearchParams({
          client_id: id,
          code_challenge: createHash("sha256").update(verifier).digest("base64url"),
          code_challenge_method: "S256",
          redirect_uri: CALLBACK,
          response_type: "code",
        })}`,
      )
    const provider = locationOf(await authorizeAs(client_id))
    const back = locationOf(await at(`/oauth/callback?code=c&state=${provider.searchParams.get("state") ?? ""}`))
    const issued = await at(
      "/oauth/token",
      form({
        client_id,
        code: back.searchParams.get("code") ?? "",
        code_verifier: verifier,
        grant_type: "authorization_code",
      }),
    )
    expect(issued.status).toBe(200)
    const { refresh_token } = (await issued.json()) as { refresh_token: string }
    expect((await at("/oauth/token", form({ client_id, grant_type: "refresh_token", refresh_token }))).status).toBe(200)

    expect((await authorizeAs("https://evil.example/client")).status).toBe(400)
    const unfetched = await authorizeAs("https://claude.ai/missing")
    expect(unfetched.status).toBe(503)
    expect(unfetched.headers.get("location")).toBeNull()
  })

  it("waits for an acceptSignIn that asks a registry, at sign-in and on refresh", async () => {
    const at = async (url: string, init: RequestInit = {}): Promise<Response> =>
      (await mf.dispatchFetch(url, { ...init, redirect: "manual" } as never)) as unknown as Response
    const setStatus = (account: string, status: string) =>
      at(`https://accounts.test/?${new URLSearchParams({ account, status })}`)
    const { client_id } = (await (
      await at("https://registry.test/oauth/register", {
        body: JSON.stringify({ redirect_uris: [CALLBACK] }),
        headers: { "content-type": "application/json" },
        method: "POST",
      })
    ).json()) as { client_id: string }
    const verifier = randomBytes(32).toString("base64url")
    const signInAs = async (account: string): Promise<URL> => {
      const provider = locationOf(
        await at(
          `https://registry.test/oauth/authorize?${new URLSearchParams({
            client_id,
            code_challenge: createHash("sha256").update(verifier).digest("base64url"),
            code_challenge_method: "S256",
            redirect_uri: CALLBACK,
            resource: "https://b.test/mcp",
            response_type: "code",
          })}`,
        ),
      )
      const state = provider.searchParams.get("state") ?? ""
      return locationOf(
        await at(`https://registry.test/oauth/callback?${new URLSearchParams({ code: account, state })}`),
      )
    }
    const token = (fields: Record<string, string>) =>
      at("https://registry.test/oauth/token", form({ client_id, ...fields }))

    expect((await signInAs("stranger")).searchParams.get("error")).toBe("access_denied")
    await setStatus("avery", "unreachable")
    const unchecked = await signInAs("avery")
    expect(unchecked.searchParams.get("error")).toBe("server_error")
    expect(unchecked.searchParams.has("code")).toBe(false)

    await setStatus("avery", "active")
    const code = (await signInAs("avery")).searchParams.get("code") ?? ""
    const issued = await token({ code, code_verifier: verifier, grant_type: "authorization_code" })
    expect(issued.status).toBe(200)
    const first = (await issued.json()) as { refresh_token: string }

    // An outage costs one refresh, not the session.
    await setStatus("avery", "unreachable")
    const failed = await token({ grant_type: "refresh_token", refresh_token: first.refresh_token })
    expect(failed.status).toBe(503)
    expect(await failed.json()).toMatchObject({ error: "server_error" })
    await setStatus("avery", "active")
    const refreshed = await token({ grant_type: "refresh_token", refresh_token: first.refresh_token })
    expect(refreshed.status).toBe(200)
    const second = (await refreshed.json()) as { refresh_token: string }

    await setStatus("avery", "suspended")
    const refused = await token({ grant_type: "refresh_token", refresh_token: second.refresh_token })
    expect(refused.status).toBe(400)
    expect(await refused.json()).toEqual({
      error: "invalid_grant",
      error_description: "This account is not active.",
    })

    const asked = (await (await at("https://accounts.test/")).json()) as ReadonlyArray<{ sub: string }>
    expect(asked.map(({ sub }) => sub)).toEqual(["stranger", "avery", "avery", "avery", "avery", "avery"])
    expect(asked.at(-1)).toEqual({
      accessToken: "upstream-avery",
      clientId: client_id,
      resource: "https://b.test/mcp",
      sub: "avery",
    })
  })

  it("pauses a sign-in for a step, in one browser, and issues the code when it resumes", async () => {
    const at = async (url: string, cookie = "", init: RequestInit = {}): Promise<Response> =>
      (await mf.dispatchFetch(new URL(url, "https://steps.test").toString(), {
        ...init,
        headers: { ...init.headers, ...(cookie === "" ? {} : { cookie }) },
        redirect: "manual",
      } as never)) as unknown as Response
    const { client_id } = (await (
      await at("/oauth/register", "", {
        body: JSON.stringify({ redirect_uris: [CALLBACK] }),
        headers: { "content-type": "application/json" },
        method: "POST",
      })
    ).json()) as { client_id: string }
    const started = await at(
      `/oauth/authorize?${new URLSearchParams({
        client_id,
        code_challenge: createHash("sha256").update("a-verifier").digest("base64url"),
        code_challenge_method: "S256",
        redirect_uri: CALLBACK,
        response_type: "code",
      })}`,
    )
    const cookie = (started.headers.get("set-cookie") ?? "").split(";")[0] ?? ""
    expect(cookie).toContain("__Host-somamcp-sign-in-")
    const state = locationOf(started).searchParams.get("state") ?? ""

    const vendor = locationOf(await at(`/oauth/callback?code=c&state=${state}`, cookie))
    expect(vendor.origin).toBe("https://vendor.example")
    const back = `/connect/callback?state=${vendor.searchParams.get("state") ?? ""}`
    expect((await at(back)).status).toBe(400)
    const resume = locationOf(await at(back, cookie)).toString()
    expect((await at(resume)).status).toBe(400)
    const done = locationOf(await at(resume, cookie))
    expect(done.origin + done.pathname).toBe(CALLBACK)
    expect(done.searchParams.has("code")).toBe(true)
  })

  it("builds the Azure provider at module scope, and serves its metadata", async () => {
    const res = (await mf.dispatchFetch(
      "https://azure.test/.well-known/oauth-authorization-server",
    )) as unknown as Response
    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({
      authorization_endpoint: "https://azure.test/oauth/authorize",
      issuer: "https://azure.test",
    })
  })

  it("refuses a wrong PKCE verifier", async () => {
    const registered = (await (
      await send("/oauth/register", {
        body: JSON.stringify({ redirect_uris: [CALLBACK] }),
        headers: { "content-type": "application/json" },
        method: "POST",
      })
    ).json()) as { client_id: string; client_secret: string }
    const challenge = createHash("sha256").update("the-right-verifier-of-enough-length-0123456789").digest("base64url")
    const html = await (
      await send(
        `/oauth/authorize?${new URLSearchParams({
          client_id: registered.client_id,
          code_challenge: challenge,
          code_challenge_method: "S256",
          redirect_uri: CALLBACK,
          response_type: "code",
        })}`,
      )
    ).text()
    const action = new URL(/<form[^>]*action="([^"]+)"/.exec(html)?.[1] ?? "about:blank")
    const transaction = /name="transaction_id" value="([^"]+)"/.exec(html)?.[1] ?? ""
    const provider = locationOf(
      await send(`${action.pathname}${action.search}`, form({ action: "approve", transaction_id: transaction })),
    )
    const back = locationOf(
      await send(`/oauth/callback?code=provider-code&state=${provider.searchParams.get("state") ?? ""}`),
    )
    const res = await send(
      "/oauth/token",
      form({
        client_id: registered.client_id,
        client_secret: registered.client_secret,
        code: back.searchParams.get("code") ?? "",
        code_verifier: "a-wrong-verifier-of-enough-length-0123456789",
        grant_type: "authorization_code",
      }),
    )
    expect(res.status).toBe(400)
    expect(await res.json()).toMatchObject({ error: "invalid_grant" })
  })
})
