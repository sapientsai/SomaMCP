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

/**
 * A server on a memory store whose calls can be told to fail or to wait: the next one that starts as given, such
 * as "save code:", does.
 */
const setup = async (overrides: Partial<OAuthProxyConfig> = {}) => {
  const inner = createMemoryStore()
  const failing: { next: string | undefined } = { next: undefined }
  const waiting: Array<{ call: string; go: Promise<void>; reached: () => void }> = []
  /** Holds up the next such call. `reached` settles once it is being held, and `go` lets it on. */
  const hold = (call: string) => {
    const [go, reached] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()]
    waiting.push({ call, go: go.promise, reached: reached.resolve })
    return { go: go.resolve, reached: reached.promise }
  }
  const guard =
    <A extends unknown[], R>(name: string, call: (key: string, ...rest: A) => Promise<R>) =>
    async (key: string, ...rest: A): Promise<R> => {
      const at = waiting.findIndex((held) => `${name} ${key}`.startsWith(held.call))
      if (at >= 0) {
        const [held] = waiting.splice(at, 1)
        held?.reached()
        await held?.go
      }
      if (failing.next === undefined || !`${name} ${key}`.startsWith(failing.next)) return call(key, ...rest)
      failing.next = undefined
      throw new Error(`${name} failed`)
    }
  const store: TokenStore = {
    ...inner,
    add: guard("add", inner.add ?? (() => Promise.resolve(false))),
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
  return { client_id, failing, hold, provider, redeem, refresh, server, store }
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

  it("is good again once the first has failed, and used once it has succeeded", async () => {
    const failed = await running()
    failed.answer.resolve(json({}, 500))
    expect((await failed.first).isLeft()).toBe(true)
    expect((await failed.refresh(failed.refresh_token)).isRight()).toBe(true)

    const done = await running({ refreshRetryWindow: 0 })
    done.answer.resolve(json(upstreamTokens(2)))
    expect((await done.first).isRight()).toBe(true)
    expect(wire(await done.refresh(done.refresh_token)).code).toBe("invalid_grant")
  })

  it("is used, and not running, after a refusal", async () => {
    const allowed = { now: true }
    const { answer, first, refresh, refresh_token } = await running({
      accessTokenClaims: () => (allowed.now ? { claims: {} } : { refuse: "Not any more." }),
    })
    allowed.now = false
    answer.resolve(json(upstreamTokens(2)))
    expect(left(await first)._tag).toBe("SignInRefused")
    expect(wire(await refresh(refresh_token)).code).toBe("invalid_grant")
  })

  it("is told to try again when the first fails, and puts the token back, between its two looks", async () => {
    const { answer, first, hold, refresh, refresh_token } = await running()
    const asking = hold("get refreshing:")
    const second = refresh(refresh_token)
    await asking.reached
    answer.resolve(json({}, 500))
    await first
    asking.go()
    expect(wire(await second)).toMatchObject({ code: "server_error", status: 503 })
    expect((await refresh(refresh_token)).isRight()).toBe(true)
  })

  it("is told to try again during a second refresh, after a first that failed", async () => {
    const { answer, first, provider, refresh, refresh_token } = await running()
    answer.resolve(json({}, 500))
    await first
    const asked = Promise.withResolvers<void>()
    const next = Promise.withResolvers<Response>()
    provider.queue(() => {
      asked.resolve()
      return next.promise
    })
    const second = refresh(refresh_token)
    await asked.promise
    expect(wire(await refresh(refresh_token))).toMatchObject({ code: "server_error", status: 503 })
    next.resolve(json(upstreamTokens(2)))
    expect((await second).isRight()).toBe(true)
  })

  it("reads as used at once, also after a request that saw it live and was held up until the end", async () => {
    const { client_id, hold, refresh, server } = await setup({ refreshRetryWindow: 0 })
    const { refresh_token } = await issueTokens(server, client_id)
    const noting = hold("add refreshing:")
    const late = refresh(refresh_token)
    await noting.reached
    expect((await refresh(refresh_token)).isRight()).toBe(true)
    noting.go()
    expect(wire(await late).code).toBe("invalid_grant")
    expect(wire(await refresh(refresh_token)).code).toBe("invalid_grant")
  })

  it.each(["add refreshing:", "take mapping:", "get refreshed:"])(
    "never reads as used to one of two that meet at %s",
    async (call) => {
      const { client_id, hold, refresh, server } = await setup()
      const { refresh_token } = await issueTokens(server, client_id)
      const held = hold(call)
      const both = [refresh(refresh_token), refresh(refresh_token)]
      await held.reached
      await Promise.race(both)
      held.go()
      const answers = await Promise.all(both)
      expect(answers.some((answer) => answer.isRight())).toBe(true)
      expect(answers.filter((answer) => answer.isLeft()).map((answer) => left(answer)._tag)).not.toContain(
        "InvalidGrant",
      )
    },
  )

  it.each<[string, TokenStore["add"]]>([
    ["has no add", undefined],
    // As the disk store's does on a disk with no hard links.
    ["has an add that rejects", () => Promise.reject(new Error("EPERM"))],
    [
      "has an add that throws",
      () => {
        throw new Error("EPERM")
      },
    ],
  ])("works the same when the store %s", async (_name, add) => {
    const store = { ...createMemoryStore(), add }
    const { answer, first, refresh, refresh_token } = await running({ store })
    expect(wire(await refresh(refresh_token))).toMatchObject({ code: "server_error", status: 503 })
    answer.resolve(json(upstreamTokens(2)))
    expect(right(await first)).toEqual(right(await refresh(refresh_token)))
    const { client_id, redeem, server } = await setup({ store })
    const signedIn = await signIn(server, client_id)
    const both = await Promise.all([redeem(signedIn), redeem(signedIn)])
    expect(both.filter((answered) => answered.isRight())).toHaveLength(1)
    expect((await redeem(signedIn)).isLeft()).toBe(true)
  })

  it("is refreshed all the same when no note can be saved", async () => {
    const { client_id, refresh, server, store } = await setup()
    const { refresh_token } = await issueTokens(server, client_id)
    const { add, save } = store
    vi.spyOn(store, "add").mockImplementation((key, value, ttl) =>
      key.startsWith("refreshing:")
        ? Promise.reject(new Error("disk full"))
        : (add?.(key, value, ttl) ?? Promise.resolve(false)),
    )
    vi.spyOn(store, "save").mockImplementation((key, value, ttl) =>
      key.startsWith("refreshing:") ? Promise.reject(new Error("disk full")) : save(key, value, ttl),
    )
    expect((await refresh(refresh_token)).isRight()).toBe(true)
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

  it("leaves the code good when the refresh token, the second of the two, is what it can't save", async () => {
    const { client_id, hold, failing, redeem, server } = await setup()
    const signedIn = await signIn(server, client_id)
    const access = hold("save mapping:")
    const first = redeem(signedIn)
    await access.reached
    access.go()
    const second = hold("save mapping:")
    await second.reached
    failing.next = "save mapping:"
    second.go()
    await expect(first).rejects.toThrow("save failed")
    expect((await redeem(signedIn)).isRight()).toBe(true)
  })

  it("leaves the code good when another request with it had just been told that it was used", async () => {
    const { client_id, failing, hold, redeem, server } = await setup()
    const signedIn = await signIn(server, client_id)
    const losing = hold("take code:")
    const loser = redeem(signedIn)
    await losing.reached
    const saving = hold("save upstream:")
    const winner = redeem(signedIn)
    await saving.reached
    // The loser takes the marker the winner left, and is held up before it puts it back.
    const marking = hold("add code:")
    losing.go()
    await marking.reached
    failing.next = "save upstream:"
    saving.go()
    await expect(winner).rejects.toThrow("save failed")
    marking.go()
    expect(left(await loser)).toMatchObject({ reason: "The authorization code was already used." })
    expect((await redeem(signedIn)).isRight()).toBe(true)
    expect(left(await redeem(signedIn))).toMatchObject({ reason: "The authorization code was already used." })
  })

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
