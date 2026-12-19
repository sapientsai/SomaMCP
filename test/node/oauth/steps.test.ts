// A step between the provider's sign-in and the client's code (`afterSignIn`), over HTTP: each
// browser is a cookie jar, because which browser is asking is half of what is tested.
import { afterEach, describe, expect, it, vi } from "vitest"

import { createAzureProvider, createOAuthProxyProvider, createServer } from "../../../src/node/index.js"
import type { OAuthAuthProvider } from "../../../src/oauth/provider.js"
import type { OAuthProxyConfig } from "../../../src/oauth/server.js"
import type { SignInStep } from "../../../src/oauth/steps.js"
import { AUTHORIZE, CALLBACK, createFakeProvider, json, pkcePair, quiet, spyStore, TOKEN } from "./harness.js"

const BASE = "https://auth.test"
const VENDOR = "https://vendor.example/authorize"
const TENANT = "11111111-2222-3333-4444-555555555555"

const providers: OAuthAuthProvider[] = []
afterEach(() => {
  providers.splice(0).forEach((p) => p.close())
  vi.useRealTimers()
})

const idToken = (claims: Record<string, unknown>) =>
  [{ alg: "none" }, claims].map((part) => Buffer.from(JSON.stringify(part)).toString("base64url")).join(".") + ".x"

/** A server whose step sends people to a vendor until `connected` holds their `sub`. */
const setup = (overrides: Partial<OAuthProxyConfig> = {}) => {
  const fake = createFakeProvider()
  const { saves, store } = spyStore()
  const connected = new Set<unknown>()
  const steps: SignInStep[] = []
  const auth = createOAuthProxyProvider({
    afterSignIn: async (step) => {
      steps.push(step)
      await Promise.resolve()
      return connected.has(step.claims.sub)
        ? undefined
        : Response.redirect(`${VENDOR}?${new URLSearchParams({ state: step.transactionId })}`)
    },
    allowedRedirectUriPatterns: ["https://claude.ai/*"],
    baseUrl: BASE,
    encryptionKey: false,
    fetch: fake.fetch,
    jwtSigningKey: "test-signing-key",
    logger: quiet,
    scopes: ["openid", "User.Read"],
    store,
    upstream: {
      authorizationEndpoint: AUTHORIZE,
      clientId: "upstream-client",
      clientSecret: "upstream-secret",
      name: "Example",
      tokenEndpoint: TOKEN,
    },
    ...overrides,
  })
  providers.push(auth)
  const server = createServer({ auth, enableDashboard: false, name: "auth", version: "1.0.0" })
  // The caller's own route: the vendor comes back here, and the account is connected to who is signing in.
  server.addRoute({
    handler: async (c) => {
      const step = await auth.pausedSignIn(c.req.raw, c.req.query("state") ?? "")
      if (step === undefined) return new Response("Not your sign-in.", { status: 400 })
      connected.add(step.claims.sub)
      return Response.redirect(step.resumeUrl)
    },
    method: "GET",
    path: "/connect/callback",
    protected: false,
  })
  return { auth, connected, fake, saves, server, steps }
}

type Env = Pick<ReturnType<typeof setup>, "fake" | "server">

/** A browser: it keeps the cookies it is given, and follows nothing by itself. */
const openBrowser = (env: Env) => {
  const jar = new Map<string, string>()
  const visit = async (url: string, init: RequestInit = {}): Promise<Response> => {
    const cookie = [...jar].map(([name, value]) => `${name}=${value}`).join("; ")
    const response = await env.server.fetch(
      new Request(new URL(url, BASE), { ...init, headers: { ...init.headers, ...(cookie === "" ? {} : { cookie }) } }),
    )
    response.headers.getSetCookie().forEach((line) => {
      const [pair = ""] = line.split(";")
      jar.set(pair.slice(0, pair.indexOf("=")), pair.slice(pair.indexOf("=") + 1))
    })
    return response
  }
  return { jar, visit }
}

type Browser = ReturnType<typeof openBrowser>

const to = (response: Response): URL => new URL(response.headers.get("location") ?? "about:blank")

const registerClient = async (env: Env): Promise<string> =>
  (
    (await (
      await env.server.fetch(
        new Request(`${BASE}/oauth/register`, {
          body: JSON.stringify({ client_name: "Claude", redirect_uris: [CALLBACK] }),
          headers: { "content-type": "application/json" },
          method: "POST",
        }),
      )
    ).json()) as { client_id: string }
  ).client_id

/** From the client's link to the provider's door: the callback URL the provider would send the browser to. */
const throughConsent = async (env: Env, browser: Browser, params: Record<string, string> = {}) => {
  const clientId = await registerClient(env)
  const pkce = pkcePair()
  const started = await browser.visit(
    `/oauth/authorize?${new URLSearchParams({
      client_id: clientId,
      code_challenge: pkce.challenge,
      code_challenge_method: "S256",
      redirect_uri: CALLBACK,
      response_type: "code",
      state: "client-state",
      ...params,
    })}`,
  )
  const transaction = /name="transaction_id" value="([^"]+)"/.exec(await started.clone().text())?.[1] ?? ""
  const approved = await browser.visit("/oauth/consent", {
    body: new URLSearchParams({ action: "approve", transaction_id: transaction }).toString(),
    headers: { "content-type": "application/x-www-form-urlencoded" },
    method: "POST",
  })
  const state = to(approved).searchParams.get("state") ?? ""
  return { callback: `/oauth/callback?${new URLSearchParams({ code: "c", state })}`, clientId, pkce, started }
}

/** Signs in as `sub` up to the first thing the server answers after the provider. */
const signInAs = async (env: Env, browser: Browser, sub: string, params: Record<string, string> = {}) => {
  const flow = await throughConsent(env, browser, params)
  env.fake.queue(json({ access_token: `access-${sub}`, id_token: idToken({ sub }), refresh_token: `refresh-${sub}` }))
  return { ...flow, answer: await browser.visit(flow.callback) }
}

const codesIn = (saves: ReturnType<typeof setup>["saves"]) => saves.filter(({ key }) => key.startsWith("code:"))

describe("afterSignIn", () => {
  it("pauses for the step, resumes, and issues the client's code", async () => {
    const env = setup()
    const browser = openBrowser(env)
    const { answer, clientId, pkce } = await signInAs(env, browser, "avery")
    expect(answer.status).toBe(302)
    expect(answer.headers.get("cache-control")).toBe("no-store")
    expect(to(answer).origin + to(answer).pathname).toBe(VENDOR)
    expect(codesIn(env.saves)).toEqual([])

    const connectedAt = await browser.visit(`/connect/callback?state=${to(answer).searchParams.get("state") ?? ""}`)
    const done = to(await browser.visit(to(connectedAt).toString()))
    expect(done.origin + done.pathname).toBe(CALLBACK)
    expect(done.searchParams.get("state")).toBe("client-state")

    const issued = await browser.visit("/oauth/token", {
      body: new URLSearchParams({
        client_id: clientId,
        code: done.searchParams.get("code") ?? "",
        code_verifier: pkce.verifier,
        grant_type: "authorization_code",
      }).toString(),
      headers: { "content-type": "application/x-www-form-urlencoded" },
      method: "POST",
    })
    expect(issued.status).toBe(200)
    const { access_token } = (await issued.json()) as { access_token: string }
    expect((await env.auth.upstreamTokens(access_token))?.accessToken).toBe("access-avery")
  })

  it("is told who signed in and what for, and pausedSignIn tells the step's route the same", async () => {
    const env = setup({ consentRequired: true, resources: ["https://notes.test/mcp"] })
    const browser = openBrowser(env)
    const { answer, clientId } = await signInAs(env, browser, "avery", { resource: "https://notes.test/mcp" })
    const transactionId = to(answer).searchParams.get("state") ?? ""
    expect(env.steps).toHaveLength(1)
    expect(env.steps[0]).toMatchObject({
      claims: { sub: "avery" },
      clientId,
      resource: "https://notes.test/mcp",
      resumeUrl: `${BASE}/oauth/resume?transaction_id=${transactionId}`,
      tokens: { accessToken: "access-avery" },
      transactionId,
    })
    const cookie = [...browser.jar].map(([name, value]) => `${name}=${value}`).join("; ")
    const asked = (headers: Record<string, string>) =>
      env.auth.pausedSignIn(new Request(`${BASE}/connect/callback`, { headers }), transactionId)
    expect(await asked({ cookie })).toEqual(env.steps[0])
    expect(await asked({})).toBeUndefined()
  })

  it("goes straight to the code when there is nothing to ask", async () => {
    const env = setup()
    env.connected.add("avery")
    const { answer } = await signInAs(env, openBrowser(env), "avery")
    expect(to(answer).searchParams.has("code")).toBe(true)
    expect(env.saves.filter(({ key }) => key.startsWith("paused:"))).toEqual([])
  })

  it("can't be skipped: resuming before the step is done asks for it again, and then still works", async () => {
    const env = setup()
    const browser = openBrowser(env)
    const { answer } = await signInAs(env, browser, "avery")
    const state = to(answer).searchParams.get("state") ?? ""
    const resumeUrl = `/oauth/resume?transaction_id=${state}`
    const early = await browser.visit(resumeUrl)
    expect(to(early).origin + to(early).pathname).toBe(VENDOR)
    expect(codesIn(env.saves)).toEqual([])
    await browser.visit(`/connect/callback?state=${state}`)
    expect(to(await browser.visit(resumeUrl)).searchParams.has("code")).toBe(true)
  })

  it("shows a page of the caller's own, with its status and headers", async () => {
    const env = setup({
      afterSignIn: () =>
        new Response("<h1>Paste your key</h1>", {
          headers: { "content-type": "text/html", "x-own": "1" },
          status: 200,
        }),
    })
    const { answer } = await signInAs(env, openBrowser(env), "avery")
    expect(answer.status).toBe(200)
    expect(answer.headers.get("x-own")).toBe("1")
    expect(await answer.text()).toBe("<h1>Paste your key</h1>")
  })

  it("issues one code however often a sign-in is resumed, at once or later", async () => {
    const env = setup()
    const browser = openBrowser(env)
    const { answer } = await signInAs(env, browser, "avery")
    env.connected.add("avery")
    const resumeUrl = `/oauth/resume?transaction_id=${to(answer).searchParams.get("state") ?? ""}`
    const answers = await Promise.all([browser.visit(resumeUrl), browser.visit(resumeUrl), browser.visit(resumeUrl)])
    expect(answers.map(({ status }) => status).sort()).toEqual([302, 400, 400])
    expect((await browser.visit(resumeUrl)).status).toBe(400)
    expect(codesIn(env.saves)).toHaveLength(1)
  })

  it("can be resumed again when the store failed to save the client's code", async () => {
    const { store } = spyStore()
    const save = vi.spyOn(store, "save")
    const env = setup({ store })
    const browser = openBrowser(env)
    const { answer } = await signInAs(env, browser, "avery")
    env.connected.add("avery")
    const resumeUrl = `/oauth/resume?transaction_id=${to(answer).searchParams.get("state") ?? ""}`
    save.mockRejectedValueOnce(new Error("disk full"))
    expect((await browser.visit(resumeUrl)).status).toBe(500)
    expect(to(await browser.visit(resumeUrl)).searchParams.has("code")).toBe(true)
    expect((await browser.visit(resumeUrl)).status).toBe(400)
  })

  it("expires with the sign-in, and pausing again doesn't extend it", async () => {
    vi.useFakeTimers({ toFake: ["Date"] })
    const env = setup({ lifetimes: { transaction: 600 } })
    const browser = openBrowser(env)
    const { answer } = await signInAs(env, browser, "avery")
    const resumeUrl = `/oauth/resume?transaction_id=${to(answer).searchParams.get("state") ?? ""}`
    vi.setSystemTime(Date.now() + 590_000)
    const again = to(await browser.visit(resumeUrl))
    expect(again.origin + again.pathname).toBe(VENDOR)
    vi.setSystemTime(Date.now() + 11_000)
    env.connected.add("avery")
    const late = await browser.visit(resumeUrl)
    expect(late.status).toBe(400)
    expect(await late.json()).toMatchObject({ error_description: expect.stringContaining("expired") as string })
    expect(codesIn(env.saves)).toEqual([])
  })

  it("is refused, and never asked, when openid is in the scopes and no id token came", async () => {
    const env = setup()
    const browser = openBrowser(env)
    const { callback } = await throughConsent(env, browser)
    env.fake.queue(json({ access_token: "a" }))
    const back = to(await browser.visit(callback))
    expect(back.searchParams.get("error")).toBe("access_denied")
    expect(back.searchParams.get("error_description")).toContain("no id token")
    expect(env.steps).toEqual([])
    expect(codesIn(env.saves)).toEqual([])
  })

  it("still runs with empty claims when the scopes leave out openid", async () => {
    const env = setup({ scopes: ["User.Read"] })
    const browser = openBrowser(env)
    const { callback } = await throughConsent(env, browser)
    env.fake.queue(json({ access_token: "a" }))
    const answer = to(await browser.visit(callback))
    expect(answer.origin + answer.pathname).toBe(VENDOR)
    expect(env.steps[0]?.claims).toEqual({})
  })

  it("issues no code when it returns something that isn't a Response", async () => {
    const env = setup({ afterSignIn: (() => ({})) as unknown as OAuthProxyConfig["afterSignIn"] })
    const { answer } = await signInAs(env, openBrowser(env), "avery")
    expect(to(answer).searchParams.get("error")).toBe("server_error")
    expect(codesIn(env.saves)).toEqual([])
  })

  it("issues no code to a client whose registration lapsed while the sign-in was paused", async () => {
    const { store } = spyStore()
    const env = setup({ store })
    const browser = openBrowser(env)
    const { answer, clientId } = await signInAs(env, browser, "avery")
    env.connected.add("avery")
    await store.delete(`client:${clientId}`)
    const resumed = await browser.visit(`/oauth/resume?transaction_id=${to(answer).searchParams.get("state") ?? ""}`)
    expect(resumed.status).toBe(400)
    expect(await resumed.json()).toMatchObject({ error: "invalid_client" })
  })

  it("checks acceptSignIn first, and again on resume", async () => {
    const refused = new Set<unknown>(["sam"])
    const env = setup({ acceptSignIn: ({ sub }) => (refused.has(sub) ? "Suspended." : undefined) })
    const sam = await signInAs(env, openBrowser(env), "sam")
    expect(to(sam.answer).searchParams.get("error")).toBe("access_denied")
    expect(env.steps).toEqual([])

    const browser = openBrowser(env)
    const { answer } = await signInAs(env, browser, "avery")
    env.connected.add("avery")
    refused.add("avery")
    const resumed = to(
      await browser.visit(`/oauth/resume?transaction_id=${to(answer).searchParams.get("state") ?? ""}`),
    )
    expect(resumed.searchParams.get("error_description")).toBe("Suspended.")
    expect(codesIn(env.saves)).toEqual([])
  })

  it.each([
    ["rejects", () => Promise.reject(new Error("vendor.internal is down"))],
    [
      "throws",
      () => {
        throw new Error("vendor.internal is down")
      },
    ],
  ])(
    "issues no code when it %s: the client gets server_error, and only the log says why",
    async (_how, afterSignIn) => {
      const error = vi.fn()
      const env = setup({ afterSignIn, logger: { error, warn: () => {} } })
      const { answer } = await signInAs(env, openBrowser(env), "avery")
      expect(Object.fromEntries(to(answer).searchParams)).toMatchObject({
        error: "server_error",
        error_description: "The server could not finish this sign-in. Try again.",
      })
      expect(codesIn(env.saves)).toEqual([])
      expect(error).toHaveBeenCalledWith(expect.stringContaining("afterSignIn failed"), expect.any(Error))
    },
  )

  it("runs on the Azure provider too", async () => {
    const fake = createFakeProvider()
    const auth = createAzureProvider({
      afterSignIn: ({ claims }) => new Response(`Hello ${String(claims.name)}`),
      allowedRedirectUriPatterns: ["https://claude.ai/*"],
      baseUrl: BASE,
      clientId: "c",
      clientSecret: "s",
      encryptionKey: "test-encryption-key",
      fetch: fake.fetch,
      jwtSigningKey: "test-signing-key",
      logger: quiet,
      tenantId: TENANT,
    })
    providers.push(auth as unknown as OAuthAuthProvider)
    const env = { fake, server: createServer({ auth, enableDashboard: false, name: "azure", version: "1.0.0" }) }
    const browser = openBrowser(env)
    const { callback } = await throughConsent(env, browser)
    const iss = `https://login.microsoftonline.com/${TENANT}/v2.0`
    fake.queue(json({ access_token: "a", id_token: idToken({ iss, name: "Avery", tid: TENANT }) }))
    expect(await (await browser.visit(callback)).text()).toBe("Hello Avery")
  })
})

describe("the browser a sign-in with a step belongs to", () => {
  it("is refused a callback someone else started, so their sign-in can't collect its accounts", async () => {
    const env = setup()
    const attacker = openBrowser(env)
    const { callback } = await throughConsent(env, attacker)
    env.fake.queue(json({ access_token: "a", id_token: idToken({ sub: "attacker" }) }))
    const victim = await openBrowser(env).visit(callback)
    expect(victim.status).toBe(400)
    expect(await victim.json()).toMatchObject({
      error_description: expect.stringContaining("another browser") as string,
    })
    expect(env.steps).toEqual([])
  })

  it("is refused a step or a resume someone else started, which leaves that sign-in working", async () => {
    const env = setup()
    const owner = openBrowser(env)
    const { answer } = await signInAs(env, owner, "owner")
    const state = to(answer).searchParams.get("state") ?? ""
    const other = openBrowser(env)
    // A browser with a sign-in of its own, so it does hold a cookie: just not this one's.
    await signInAs(env, other, "other")
    expect(other.jar.size).toBe(1)
    expect((await other.visit(`/connect/callback?state=${state}`)).status).toBe(400)
    expect(env.connected.size).toBe(0)
    expect((await other.visit(`/oauth/resume?transaction_id=${state}`)).status).toBe(400)
    await owner.visit(`/connect/callback?state=${state}`)
    expect(to(await owner.visit(`/oauth/resume?transaction_id=${state}`)).searchParams.has("code")).toBe(true)
  })

  it("is refused with a cookie of the right name and the wrong value", async () => {
    const env = setup()
    const browser = openBrowser(env)
    const { answer } = await signInAs(env, browser, "avery")
    const [name = ""] = [...browser.jar.keys()]
    browser.jar.set(name, "guess")
    const resumed = await browser.visit(`/oauth/resume?transaction_id=${to(answer).searchParams.get("state") ?? ""}`)
    expect(resumed.status).toBe(400)
  })

  it("holds two sign-ins at once", async () => {
    const env = setup()
    const browser = openBrowser(env)
    const first = await signInAs(env, browser, "avery")
    const second = await signInAs(env, browser, "avery")
    env.connected.add("avery")
    const resume = async ({ answer }: typeof first) =>
      to(await browser.visit(`/oauth/resume?transaction_id=${to(answer).searchParams.get("state") ?? ""}`))
    expect((await resume(first)).searchParams.has("code")).toBe(true)
    expect((await resume(second)).searchParams.has("code")).toBe(true)
  })

  it("gets a cookie that is HttpOnly, Lax, short-lived, and locked to this https host", async () => {
    const env = setup()
    const { started } = await throughConsent(env, openBrowser(env))
    const [cookie = "", ...rest] = started.headers.getSetCookie()
    expect(rest).toEqual([])
    expect(cookie).toMatch(
      /^__Host-somamcp-sign-in-[\w-]{43}=[\w-]{43}; Max-Age=600; Path=\/; HttpOnly; SameSite=Lax; Secure$/,
    )
  })

  it("gets it on the redirect too, when there is no consent page, and without Secure on http", async () => {
    const env = setup({ baseUrl: "http://localhost:3000", consentRequired: false })
    const { started } = await throughConsent(env, openBrowser(env))
    expect(started.status).toBe(302)
    expect(started.headers.get("set-cookie")).toMatch(/^somamcp-sign-in-.*; SameSite=Lax$/)
  })

  it("gets no cookie and no resume route from a server with no step, and may finish anywhere, as before", async () => {
    const env = setup({ afterSignIn: undefined })
    const { callback, started } = await throughConsent(env, openBrowser(env))
    expect(started.headers.getSetCookie()).toEqual([])
    env.fake.queue(json({ access_token: "a", id_token: idToken({ sub: "avery" }) }))
    expect(to(await openBrowser(env).visit(callback)).searchParams.has("code")).toBe(true)
    expect((await openBrowser(env).visit("/oauth/resume?transaction_id=x")).status).toBe(404)
    expect(
      env.saves
        .filter(({ key }) => key.startsWith("transaction:"))
        .every(({ value }) => !JSON.stringify(value).includes('"browser"')),
    ).toBe(true)
  })
})
