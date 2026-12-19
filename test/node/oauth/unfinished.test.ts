// Sign-ins and refreshes cut across by something else: a revocation, a second request, or a store that fails
// partway. None may cost a user their sign-in, or give tokens to one whose sign-ins were revoked.
import { afterEach, describe, expect, it, vi } from "vitest"

import type { AccessTokenKey } from "../../../src/oauth/keys.js"
import type { OAuthProxyConfig } from "../../../src/oauth/server.js"
import { createMemoryStore } from "../../../src/oauth/stores/memory.js"
import type { TokenStore } from "../../../src/oauth/stores/types.js"
import {
  createFakeProvider,
  createTestServer,
  issueTokens,
  json,
  left,
  quiet,
  register,
  right,
  signIn,
  upstreamTokens,
  wire,
} from "./harness.js"

const b64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url")
const withUser = (n: number) =>
  json({ ...upstreamTokens(n), id_token: `${b64({ alg: "none" })}.${b64({ sub: "ada" })}.x` })

const closers: Array<() => void> = []
afterEach(() => {
  closers.splice(0).forEach((close) => close())
  vi.restoreAllMocks()
})

/** A server on a memory store, and one call of the store to fail: the next whose name and key match. */
const setup = async (overrides: Partial<OAuthProxyConfig> = {}) => {
  const inner = createMemoryStore()
  const failing: { next: string | undefined } = { next: undefined }
  const guard =
    <A extends unknown[], R>(name: string, call: (key: string, ...rest: A) => Promise<R>) =>
    async (key: string, ...rest: A): Promise<R> => {
      if (failing.next === undefined || !`${name} ${key}`.startsWith(failing.next)) return call(key, ...rest)
      failing.next = undefined
      throw new Error(`${name} failed`)
    }
  const store: TokenStore = {
    ...inner,
    get: guard("get", inner.get),
    save: guard("save", inner.save),
    take: guard("take", inner.take),
  }
  const provider = createFakeProvider()
  const server = createTestServer(provider, { store, ...overrides })
  closers.push(() => server.close())
  const { client_id } = await register(server)
  const refresh = (refreshToken = "", clientId = client_id) =>
    server.token({ clientId, grantType: "refresh_token", refreshToken })
  const redeem = ({ code, verifier }: { code: string; verifier: string }) =>
    server.token({ clientId: client_id, code, codeVerifier: verifier, grantType: "authorization_code" })
  return { client_id, failing, provider, redeem, refresh, server, store }
}

describe("a code redeemed after its user was revoked", () => {
  it("gets no tokens, also where a gateway would have checked them by itself", async () => {
    const { privateKey } = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
      "sign",
      "verify",
    ])
    const signing = { ...(await crypto.subtle.exportKey("jwk", privateKey)), alg: "ES256", kid: "k" } as AccessTokenKey
    const { client_id, provider, redeem, server } = await setup({ accessTokenKeys: { signing } })
    provider.queue(withUser(1))
    const signedIn = await signIn(server, client_id)
    await server.revokeUser("ada")
    expect(wire(await redeem(signedIn))).toEqual({
      code: "invalid_grant",
      description: "This sign-in was revoked. Sign in again.",
      status: 400,
    })
    expect(left(await redeem(signedIn))).toMatchObject({ reason: "The authorization code was already used." })
  })

  it("gets none when the revocation comes while accessTokenClaims is answering", async () => {
    const revoke: { now: () => Promise<void> } = { now: () => Promise.resolve() }
    const { client_id, provider, redeem, server } = await setup({
      accessTokenClaims: async () => {
        await revoke.now()
        return { claims: {} }
      },
    })
    provider.queue(withUser(1))
    const signedIn = await signIn(server, client_id)
    revoke.now = () => server.revokeUser("ada")
    expect(left(await redeem(signedIn))._tag).toBe("SignInRefused")
  })
})

describe("a refresh token sent again while its refresh is running", () => {
  const running = async (overrides: Partial<OAuthProxyConfig> = {}) => {
    const made = await setup(overrides)
    const { refresh_token } = await issueTokens(made.server, made.client_id)
    const asked = Promise.withResolvers<void>()
    const answer = Promise.withResolvers<Response>()
    made.provider.queue(() => {
      asked.resolve()
      return answer.promise
    })
    const first = made.refresh(refresh_token)
    await asked.promise
    return { ...made, answer, first, refresh_token }
  }

  it("is told to try again, and then gets the first one's answer", async () => {
    const { answer, first, provider, refresh, refresh_token } = await running()
    const before = provider.requests.length
    expect(wire(await refresh(refresh_token))).toMatchObject({ code: "server_error", status: 503 })
    expect(wire(await refresh(refresh_token, ""))).toMatchObject({ code: "server_error", status: 503 })
    expect(provider.requests).toHaveLength(before)
    answer.resolve(json(upstreamTokens(2)))
    expect(right(await refresh(refresh_token).then(async (early) => (early.isRight() ? early : first)))).toEqual(
      right(await first),
    )
    expect(right(await refresh(refresh_token))).toEqual(right(await first))
  })

  it("is refused to another client", async () => {
    const { answer, first, refresh, refresh_token, server } = await running()
    const other = await register(server)
    expect(wire(await refresh(refresh_token, other.client_id)).code).toBe("invalid_grant")
    answer.resolve(json(upstreamTokens(2)))
    await first
  })

  it("is told the truth once the first has ended: good again after a failure, used after a refusal", async () => {
    const failed = await running()
    failed.answer.resolve(json({}, 500))
    expect((await failed.first).isLeft()).toBe(true)
    expect((await failed.refresh(failed.refresh_token)).isRight()).toBe(true)

    const done = await running({ refreshRetryWindow: 0 })
    done.answer.resolve(json(upstreamTokens(2)))
    expect((await done.first).isRight()).toBe(true)
    expect(wire(await done.refresh(done.refresh_token)).code).toBe("invalid_grant")
  })

  it("never reads as used to one of many that race for it", async () => {
    const { client_id, refresh, server } = await setup()
    const { refresh_token } = await issueTokens(server, client_id)
    const answers = await Promise.all(Array.from({ length: 8 }, () => refresh(refresh_token)))
    expect(answers.some((answer) => answer.isRight())).toBe(true)
    expect(answers.filter((answer) => answer.isLeft()).map((answer) => left(answer)._tag)).not.toContain("InvalidGrant")
  })
})

describe("a store that fails partway", () => {
  it("doesn't cost the sign-in the provider's new refresh token", async () => {
    const { client_id, failing, provider, refresh, server } = await setup()
    provider.queue(withUser(1))
    const { refresh_token } = await issueTokens(server, client_id)
    provider.queue(() => {
      // The look for a revocation after the provider answered.
      failing.next = "get revoked:"
      return Promise.resolve(withUser(2))
    })
    await expect(refresh(refresh_token)).rejects.toThrow("get failed")
    expect((await refresh(refresh_token)).isRight()).toBe(true)
    const sent = provider.requests.map(({ body }) => body.get("refresh_token")).filter((token) => token !== null)
    expect(sent).toEqual(["refresh-1", "refresh-2"])
  })

  it.each(["save code:", "save upstream:", "save mapping:"])(
    "leaves the code good for another try when it fails to %s",
    async (call) => {
      const { client_id, failing, redeem, server } = await setup()
      const signedIn = await signIn(server, client_id)
      failing.next = call
      await expect(redeem(signedIn)).rejects.toThrow("save failed")
      expect((await redeem(signedIn)).isRight()).toBe(true)
      expect(left(await redeem(signedIn))).toMatchObject({ reason: "The authorization code was already used." })
    },
  )

  it("logs what it could not put back, and passes on the first error", async () => {
    const said = vi.spyOn(quiet, "error")
    const { client_id, redeem, server, store } = await setup()
    const signedIn = await signIn(server, client_id)
    vi.spyOn(store, "save").mockRejectedValue(new Error("disk full"))
    await expect(redeem(signedIn)).rejects.toThrow("disk full")
    expect(said).toHaveBeenCalledWith(
      expect.stringContaining("could not put back an authorization code"),
      expect.any(Error),
    )
  })
})
