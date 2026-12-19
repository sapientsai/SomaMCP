import { Option, type Wire } from "functype"

import type { AtomicTokenStore } from "../oauth/stores/types.js"

/** The calls `createDurableObjectStore` makes on an `OAuthStoreObject`, over RPC. */
export type OAuthStoreStub = {
  add: (key: string, json: string, expires: Wire<number | null>) => Promise<boolean>
  delete: (key: string) => Promise<void>
  get: (key: string) => Promise<Wire<string | undefined>>
  save: (key: string, json: string, expires: Wire<number | null>) => Promise<void>
  sweep: () => Promise<void>
  take: (key: string) => Promise<Wire<string | undefined>>
}

/** A binding to `OAuthStoreObject`, such as `env.OAUTH_STORE`. */
export type OAuthStoreNamespace = {
  get: (id: never) => OAuthStoreStub
  idFromName: (name: string) => unknown
}

export type DurableObjectStoreOptions = {
  /** The binding to `OAuthStoreObject`. */
  namespace: OAuthStoreNamespace
  /** Names the objects, so two servers can share one binding. Default "somamcp-oauth". */
  name?: string
  /**
   * How many objects to spread records over, by a hash of each key. Default 1. Each object
   * runs one call at a time, so a busy server may want more. Pick it once and never change
   * it: a change moves some keys to other objects, where they are no longer found. That loses
   * sign-ins, and revocations too, so a revoked user could be let back in.
   */
  shards?: number
}

/** FNV-1a, 32 bits: picks a key's shard. Stable across runtimes and releases. */
const hash = (key: string): number =>
  Array.from(new TextEncoder().encode(key)).reduce((h, byte) => Math.imul(h ^ byte, 0x01000193) >>> 0, 0x811c9dc5)

const parse = (json: Wire<string | undefined>): unknown =>
  Option(json)
    .map((text) => JSON.parse(text) as unknown)
    .orUndefined()

/**
 * @interop Refused when the store is created: the factory has no other way to report a bad
 * option, and a NaN or fractional count would scatter keys unpredictably.
 */
const shardCount = (shards: number): number => {
  if (!Number.isSafeInteger(shards) || shards < 1)
    throw new Error(`[somamcp/cloudflare] shards must be a whole number of at least 1; got ${String(shards)}.`)
  return shards
}

/**
 * A `TokenStore` in Durable Objects, shared by every isolate of every Worker bound to the
 * same class. `take` runs as one statement inside the object, so a code or refresh token is
 * used once. Nothing is called until the first request, so it can be built at module scope.
 */
export const createDurableObjectStore = (options: DurableObjectStoreOptions): AtomicTokenStore => {
  const name = options.name ?? "somamcp-oauth"
  const shards = shardCount(options.shards ?? 1)
  const stub = (shard: number): OAuthStoreStub =>
    options.namespace.get(options.namespace.idFromName(`${name}/${shard}`) as never)
  const objectFor = (key: string): OAuthStoreStub => stub(hash(key) % shards)

  // A falsy ttl never expires, as everywhere else in the OAuth server.
  const expiryFor = (ttl?: number): Wire<number | null> => (ttl ? Date.now() + ttl * 1000 : null)

  return {
    add: (key, value, ttl) => objectFor(key).add(key, JSON.stringify(value), expiryFor(ttl)),
    cleanup: async () => {
      await Promise.all(Array.from({ length: shards }, (_, shard) => stub(shard).sweep()))
    },
    delete: (key) => objectFor(key).delete(key),
    get: async (key) => parse(await objectFor(key).get(key)),
    save: (key, value, ttl) => objectFor(key).save(key, JSON.stringify(value), expiryFor(ttl)),
    take: async (key) => parse(await objectFor(key).take(key)),
  }
}
