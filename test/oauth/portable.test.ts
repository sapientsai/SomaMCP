// The portable entry's own rules: no timers or random values at construction (workerd refuses
// both outside a request), and the keys and store it can't make for itself.
import { afterEach, describe, expect, it, vi } from "vitest"

import { createAzureProvider, createMemoryStore, createOAuthProxyProvider } from "../../src/oauth/index.js"

const KEY = "k".repeat(32)
const quiet = { error: () => {}, warn: () => {} }
const upstream = {
  authorizationEndpoint: "https://login.example/authorize",
  clientId: "c",
  clientSecret: "s",
  name: "Example",
  tokenEndpoint: "https://login.example/token",
}
const config = {
  baseUrl: "https://mcp.test",
  encryptionKey: KEY,
  jwtSigningKey: KEY,
  logger: quiet,
  scopes: ["openid"],
  store: createMemoryStore(),
  upstream,
}

afterEach(() => vi.restoreAllMocks())

describe("somamcp/oauth", () => {
  it("starts no timer and makes no random value when created, as a Worker's module scope needs", () => {
    const interval = vi.spyOn(globalThis, "setInterval")
    const timeout = vi.spyOn(globalThis, "setTimeout")
    const random = vi.spyOn(crypto, "getRandomValues")
    createOAuthProxyProvider(config)
    const { store: _store, upstream: _upstream, ...shared } = config
    createAzureProvider({ ...shared, clientId: "c", clientSecret: "s", tokenStorage: createMemoryStore() })
    createMemoryStore()
    expect(interval).not.toHaveBeenCalled()
    expect(timeout).not.toHaveBeenCalled()
    expect(random).not.toHaveBeenCalled()
  })

  it.each([
    ["no store", { store: undefined }, "store is required"],
    ["a short signing key", { jwtSigningKey: "short" }, "jwtSigningKey must be at least 32 characters"],
    ["a short encryption key", { encryptionKey: "short" }, "encryptionKey must be at least 32 characters, or false"],
    [
      "a store without take",
      { store: { ...createMemoryStore(), take: undefined } },
      "store must implement take, as one atomic operation",
    ],
  ])("refuses %s, at creation", (_label, change, message) => {
    expect(() => createOAuthProxyProvider({ ...config, ...change } as typeof config)).toThrow(message)
  })

  it("gives the key hint only when a key is the problem", () => {
    expect(() =>
      createOAuthProxyProvider({ ...config, store: { ...createMemoryStore(), take: undefined } } as never),
    ).not.toThrow("openssl")
    expect(() => createOAuthProxyProvider({ ...config, jwtSigningKey: "short" })).toThrow("openssl rand -base64 32")
  })

  it("names tokenStorage for the Azure provider, and allows encryptionKey: false", () => {
    const { store: _store, upstream: _upstream, ...shared } = config
    expect(() =>
      createAzureProvider({ ...shared, clientId: "c", clientSecret: "s", tokenStorage: undefined } as never),
    ).toThrow("tokenStorage is required")
    expect(() =>
      createAzureProvider({
        ...shared,
        clientId: "c",
        clientSecret: "s",
        tokenStorage: { ...createMemoryStore(), take: undefined },
      } as never),
    ).toThrow("tokenStorage must implement take, as one atomic operation.")
    expect(() => createOAuthProxyProvider({ ...config, encryptionKey: false })).not.toThrow()
  })
})

describe("the portable memory store", () => {
  it("never returns an expired entry, and sweeps them on a write at most once a minute", async () => {
    vi.useFakeTimers({ now: 1_000_000, toFake: ["Date"] })
    const store = createMemoryStore()
    await store.save("old", 1, 1)
    vi.setSystemTime(1_002_000)
    expect(await store.get("old")).toBeUndefined()
    await store.save("a", 1, 1)
    vi.setSystemTime(1_064_000)
    await store.save("b", 1)
    expect(await store.get("a")).toBeUndefined()
    expect(await store.get("b")).toBe(1)
    vi.useRealTimers()
  })
})
