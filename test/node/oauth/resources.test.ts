// Tokens bound to the MCP server they were asked for (RFC 8707), over HTTP as a client sees it.
import { afterEach, describe, expect, it, vi } from "vitest"

import { createMemoryStore, createOAuthProxyProvider, createServer } from "../../../src/node/index.js"
import { readClaims } from "../../../src/oauth/jwt.js"
import type { OAuthAuthProvider } from "../../../src/oauth/provider.js"
import { canonicalResource } from "../../../src/oauth/resources.js"
import type { TokenStore } from "../../../src/oauth/stores/types.js"
import { AUTHORIZE, BASE, CALLBACK, createFakeProvider, pkcePair, quiet, spyStore, TOKEN } from "./harness.js"

const OWN = `${BASE}/mcp`
const OURA = "https://oura.test/mcp"
const RESCUE = "https://rescuetime.test/mcp"

const made: OAuthAuthProvider[] = []
afterEach(() => {
  made.splice(0).forEach((p) => p.close())
  vi.useRealTimers()
})

type Config = Parameters<typeof createOAuthProxyProvider>[0]

const gateway = (
  resources: Config["resources"],
  {
    encryptionKey = "k",
    endpoint,
    store = createMemoryStore(),
  }: { encryptionKey?: false | string; endpoint?: string; store?: TokenStore } = {},
) => {
  const upstream = createFakeProvider()
  const auth = createOAuthProxyProvider({
    allowedRedirectUriPatterns: ["https://claude.ai/*"],
    baseUrl: BASE,
    consentRequired: false,
    encryptionKey,
    fetch: upstream.fetch,
    jwtSigningKey: "j",
    logger: quiet,
    resources,
    scopes: ["openid", "User.Read"],
    store,
    upstream: {
      authorizationEndpoint: AUTHORIZE,
      clientId: "upstream-client",
      clientSecret: "upstream-secret",
      name: "Example",
      tokenEndpoint: TOKEN,
    },
  })
  made.push(auth)
  const server = createServer({
    auth,
    backendOptions: endpoint === undefined ? undefined : { mcpPath: endpoint },
    enableDashboard: false,
    name: "gateway",
    version: "1.0.0",
  })
  return { auth, fetch: server.fetch, store, upstream }
}

type Gateway = ReturnType<typeof gateway>
type Tokens = { access_token: string; refresh_token: string }
type Answer = { body: Tokens & { error?: string }; status: number }

const withResources = (fields: Record<string, string>, resource: ReadonlyArray<string>): URLSearchParams => {
  const params = new URLSearchParams(fields)
  resource.forEach((r) => params.append("resource", r))
  return params
}

const registerClient = async ({ fetch }: Gateway): Promise<string> => {
  const res = await fetch(
    new Request(`${BASE}/oauth/register`, { body: JSON.stringify({ redirect_uris: [CALLBACK] }), method: "POST" }),
  )
  return ((await res.json()) as { client_id: string }).client_id
}

const authorize = async (
  { fetch }: Gateway,
  clientId: string,
  challenge: string,
  resource: ReadonlyArray<string>,
): Promise<URL> => {
  const params = withResources(
    {
      client_id: clientId,
      code_challenge: challenge,
      code_challenge_method: "S256",
      redirect_uri: CALLBACK,
      response_type: "code",
      state: "s",
    },
    resource,
  )
  const res = await fetch(new Request(`${BASE}/oauth/authorize?${params}`))
  expect(res.status).toBe(302)
  return new URL(res.headers.get("location") ?? "about:blank")
}

const token = async (
  { fetch }: Gateway,
  fields: Record<string, string>,
  resource: ReadonlyArray<string> = [],
): Promise<Answer> => {
  const res = await fetch(
    new Request(`${BASE}/oauth/token`, {
      body: withResources(fields, resource).toString(),
      headers: { "content-type": "application/x-www-form-urlencoded" },
      method: "POST",
    }),
  )
  return { body: (await res.json()) as Answer["body"], status: res.status }
}

/** A code for a sign-in that asked for `resource`, and how to redeem it. */
const codeFor = async (g: Gateway, resource: ReadonlyArray<string>) => {
  const clientId = await registerClient(g)
  const { challenge, verifier } = pkcePair()
  const provider = await authorize(g, clientId, challenge, resource)
  const back = await g.fetch(
    new Request(`${BASE}/oauth/callback?code=c&state=${provider.searchParams.get("state") ?? ""}`),
  )
  const code = new URL(back.headers.get("location") ?? "about:blank").searchParams.get("code") ?? ""
  const redeem = (named: ReadonlyArray<string> = []) =>
    token(g, { client_id: clientId, code, code_verifier: verifier, grant_type: "authorization_code" }, named)
  return { clientId, redeem }
}

const signIn = async (g: Gateway, resource: ReadonlyArray<string>) => {
  const { clientId, redeem } = await codeFor(g, resource)
  const { body, status } = await redeem(resource)
  expect(status).toBe(200)
  return { clientId, tokens: body }
}

const refresh = (g: Gateway, clientId: string, refreshToken: string, resource: ReadonlyArray<string> = []) =>
  token(g, { client_id: clientId, grant_type: "refresh_token", refresh_token: refreshToken }, resource)

const audOf = (jwt: string): unknown => readClaims(jwt).orThrow().aud

/** Whether the server's own MCP endpoint accepts the token. */
const opensOwn = async ({ fetch }: Gateway, bearer: string, endpoint = "/mcp"): Promise<boolean> => {
  const res = await fetch(
    new Request(`${BASE}${endpoint}`, {
      body: JSON.stringify({ id: 1, jsonrpc: "2.0", method: "tools/list" }),
      headers: {
        accept: "application/json, text/event-stream",
        authorization: `Bearer ${bearer}`,
        "content-type": "application/json",
      },
      method: "POST",
    }),
  )
  return res.status !== 401
}

const opensAt = async ({ auth }: Gateway, bearer: string, resource: string): Promise<boolean> =>
  (await auth.upstreamTokens(bearer, resource)) !== undefined

describe("a server with resources", () => {
  it("issues a token for the resource asked for, which opens that one alone", async () => {
    const g = gateway([OWN, OURA, RESCUE])
    const { tokens } = await signIn(g, [OURA])
    expect(audOf(tokens.access_token)).toBe(OURA)
    expect(audOf(tokens.refresh_token)).toBe(OURA)
    expect(readClaims(tokens.access_token).orThrow().iss).toBe(BASE)
    expect(await opensAt(g, tokens.access_token, OURA)).toBe(true)
    expect(await opensAt(g, tokens.access_token, RESCUE)).toBe(false)
    expect(await opensAt(g, tokens.access_token, OWN)).toBe(false)
    expect(await g.auth.upstreamTokens(tokens.access_token)).toBeUndefined()
    expect(await opensOwn(g, tokens.access_token)).toBe(false)
  })

  it("opens its own MCP endpoint to a token for it, and to no one else's", async () => {
    const g = gateway([OWN, OURA])
    const { tokens } = await signIn(g, [OWN])
    expect(audOf(tokens.access_token)).toBe(OWN)
    expect(await opensOwn(g, tokens.access_token)).toBe(true)
    expect(await opensAt(g, tokens.access_token, OURA)).toBe(false)
  })

  it("tells servers on its own origin apart by path, and follows a moved endpoint", async () => {
    const g = gateway([`${BASE}/a`, `${BASE}/b`], { endpoint: "/b" })
    const a = await signIn(g, [`${BASE}/a`])
    const b = await signIn(g, [`${BASE}/b`])
    expect(await opensOwn(g, a.tokens.access_token, "/b")).toBe(false)
    expect(await opensOwn(g, b.tokens.access_token, "/b")).toBe(true)
  })

  it("refuses a resource it doesn't list, none, and more than one, back at the client", async () => {
    const g = gateway([OURA, RESCUE])
    const clientId = await registerClient(g)
    const { challenge } = pkcePair()
    for (const asked of [["https://evil.test/mcp"], [], [""], [OURA, RESCUE], [`${OURA}#x`], ["oura.test/mcp"]]) {
      const back = await authorize(g, clientId, challenge, asked)
      expect(back.origin + back.pathname).toBe(CALLBACK)
      expect(back.searchParams.get("error")).toBe("invalid_target")
      expect(back.searchParams.get("state")).toBe("s")
    }
  })

  it("matches a resource in another spelling, and writes its own into aud", async () => {
    const g = gateway([OURA])
    const { tokens } = await signIn(g, ["HTTPS://Oura.test:443/mcp/"])
    expect(audOf(tokens.access_token)).toBe(OURA)
  })

  it("refuses a code for another resource without spending it, and redeems it with none named", async () => {
    const g = gateway([OURA, RESCUE])
    const { redeem } = await codeFor(g, [OURA])
    expect(await redeem([RESCUE])).toMatchObject({ body: { error: "invalid_target" }, status: 400 })
    expect(await redeem([OURA, RESCUE])).toMatchObject({ body: { error: "invalid_target" }, status: 400 })
    const { body, status } = await redeem()
    expect(status).toBe(200)
    expect(audOf(body.access_token)).toBe(OURA)
  })

  it("keeps the resource through refreshes, named or not", async () => {
    const g = gateway([OURA, RESCUE])
    const { clientId, tokens } = await signIn(g, [OURA])
    const named = await refresh(g, clientId, tokens.refresh_token, [OURA])
    expect(audOf(named.body.access_token)).toBe(OURA)
    const unnamed = await refresh(g, clientId, named.body.refresh_token)
    expect(audOf(unnamed.body.access_token)).toBe(OURA)
    expect(audOf(unnamed.body.refresh_token)).toBe(OURA)
    expect(await opensAt(g, unnamed.body.access_token, RESCUE)).toBe(false)
  })

  it("refuses a refresh for another resource, spends nothing, and asks the provider nothing", async () => {
    const g = gateway([OURA, RESCUE])
    const { clientId, tokens } = await signIn(g, [OURA])
    const asked = g.upstream.requests.length
    expect(await refresh(g, clientId, tokens.refresh_token, [RESCUE])).toMatchObject({
      body: { error: "invalid_target" },
      status: 400,
    })
    expect(g.upstream.requests).toHaveLength(asked)
    expect((await refresh(g, clientId, tokens.refresh_token, [OURA])).status).toBe(200)
  })

  it("repeats a refresh's answer for the same resource, and refuses it for another", async () => {
    const g = gateway([OURA, RESCUE])
    const { clientId, tokens } = await signIn(g, [OURA])
    const first = await refresh(g, clientId, tokens.refresh_token, [OURA])
    expect(await refresh(g, clientId, tokens.refresh_token, [RESCUE])).toMatchObject({
      body: { error: "invalid_grant" },
      status: 400,
    })
    expect(await refresh(g, clientId, tokens.refresh_token, [OURA])).toEqual(first)
    expect(await refresh(g, clientId, tokens.refresh_token)).toEqual(first)
  })
})

describe("a server with no resources", () => {
  it("ignores resource, as clients send it anyway: aud stays the issuer", async () => {
    const g = gateway(undefined)
    for (const asked of [[], [OWN], ["https://elsewhere.test/mcp"], [OURA, RESCUE], ["not a url"]]) {
      const { clientId, tokens } = await signIn(g, asked)
      expect(audOf(tokens.access_token)).toBe(BASE)
      expect(await opensOwn(g, tokens.access_token)).toBe(true)
      const { body, status } = await refresh(g, clientId, tokens.refresh_token, asked)
      expect(status).toBe(200)
      expect(audOf(body.access_token)).toBe(BASE)
    }
  })

  it("stores no resource with a sign-in, as a server with a list does", async () => {
    /** Every record a sign-in for `resource` saves, unencrypted, as JSON. */
    const savedBy = async (resources: Config["resources"]): Promise<string> => {
      const { saves, store } = spyStore()
      await signIn(gateway(resources, { encryptionKey: false, store }), [OURA])
      return JSON.stringify(saves)
    }
    expect(await savedBy([OURA])).toContain(`"resource":"${OURA}"`)
    expect(await savedBy(undefined)).not.toContain('"resource"')
  })
})

describe("setting the list on a server people are signed in to", () => {
  it("keeps them signed in to this server alone", async () => {
    const before = gateway(undefined)
    const { clientId, tokens } = await signIn(before, [OWN])
    const after = gateway([OWN, OURA], { store: before.store })
    expect(await opensOwn(after, tokens.access_token)).toBe(true)
    expect(await opensAt(after, tokens.access_token, OWN)).toBe(true)
    expect(await opensAt(after, tokens.access_token, OURA)).toBe(false)

    expect((await refresh(after, clientId, tokens.refresh_token, [OURA])).body.error).toBe("invalid_target")
    const unnamed = await refresh(after, clientId, tokens.refresh_token)
    expect(audOf(unnamed.body.access_token)).toBe(BASE)
    // Claude names the endpoint on every refresh: that ties the sign-in to it.
    const named = await refresh(after, clientId, unnamed.body.refresh_token, [OWN])
    expect(audOf(named.body.access_token)).toBe(OWN)
    expect(await opensOwn(after, named.body.access_token)).toBe(true)
  })

  it("keeps them signed in when its own endpoint is off the list, though no one new can sign in for it", async () => {
    const before = gateway(undefined)
    const { clientId, tokens } = await signIn(before, [OWN])
    const after = gateway([OURA], { store: before.store })
    expect(await opensOwn(after, tokens.access_token)).toBe(true)
    const named = await refresh(after, clientId, tokens.refresh_token, [OWN])
    expect(named.status).toBe(200)
    expect(audOf(named.body.access_token)).toBe(BASE)
    expect(await opensOwn(after, named.body.access_token)).toBe(true)
    expect(await opensAt(after, named.body.access_token, OURA)).toBe(false)
    expect((await refresh(after, clientId, named.body.refresh_token, [OURA])).body.error).toBe("invalid_target")
    const fresh = await authorize(after, clientId, pkcePair().challenge, [OWN])
    expect(fresh.searchParams.get("error")).toBe("invalid_target")
  })

  it("ends a resource's sign-ins when it comes off the list, or the list goes", async () => {
    const before = gateway([OURA, RESCUE])
    const { clientId, tokens } = await signIn(before, [OURA])
    const { redeem } = await codeFor(before, [OURA])
    for (const list of [[RESCUE], undefined]) {
      const after = gateway(list, { store: before.store })
      expect(await opensAt(after, tokens.access_token, OURA)).toBe(false)
      expect(await opensOwn(after, tokens.access_token)).toBe(false)
      expect((await refresh(after, clientId, tokens.refresh_token)).body.error).toBe("invalid_grant")
    }
    expect((await redeem()).status).toBe(200)
  })

  it("issues nothing for a code whose resource has come off the list", async () => {
    const before = gateway([OURA, RESCUE])
    const clientId = await registerClient(before)
    const { challenge, verifier } = pkcePair()
    const provider = await authorize(before, clientId, challenge, [OURA])
    const after = gateway(undefined, { store: before.store })
    const back = await after.fetch(
      new Request(`${BASE}/oauth/callback?code=c&state=${provider.searchParams.get("state") ?? ""}`),
    )
    const code = new URL(back.headers.get("location") ?? "about:blank").searchParams.get("code") ?? ""
    const answer = await token(after, {
      client_id: clientId,
      code,
      code_verifier: verifier,
      grant_type: "authorization_code",
    })
    expect(answer.body.error).toBe("invalid_grant")
  })
})

describe("the resources setting", () => {
  it("refuses an empty list and anything but an absolute http(s) URL with no fragment", () => {
    expect(() => gateway([])).toThrow("resources is empty")
    for (const bad of ["oura.test/mcp", "urn:oura", `${OURA}#x`, `${OURA}#`, "https://u:p@oura.test/mcp", ""])
      expect(() => gateway([OURA, bad])).toThrow("absolute http(s) URLs")
  })

  it("compares by scheme, host, port, path and query", () => {
    const canonical = (uri: string) => canonicalResource(uri).orUndefined()
    expect(canonical("https://MCP.test")).toBe("https://mcp.test")
    expect(canonical("https://mcp.test/")).toBe("https://mcp.test")
    expect(canonical("https://mcp.test:8443/mcp/")).toBe("https://mcp.test:8443/mcp")
    expect(canonical("https://mcp.test/MCP?a=1")).toBe("https://mcp.test/MCP?a=1")
  })
})
