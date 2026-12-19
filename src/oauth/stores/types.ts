/**
 * Where the OAuth server keeps clients, codes, transactions and tokens.
 *
 * Values are JSON-serializable. `ttl` is in seconds, and leaving it out means the entry
 * never expires. `get` and `take` resolve `undefined` (or `null`) for a key that is
 * missing or expired.
 *
 * `take` removes a key and returns its value. Codes and refresh tokens rely on it to be used
 * once, so a store shared between processes should implement it as one atomic operation. A
 * store without it gets `get` followed by `delete`, which two processes can interleave.
 *
 * `add` saves a value only when the key is absent, and resolves whether it did. Of several callers
 * adding one key at once, one gets `true`. It makes a signed assertion usable once, so it has to be one
 * atomic operation, and nothing stands in for a store without it: what needs it refuses that store. An
 * entry that has expired may still count as present until it is swept.
 */
export type TokenStore = {
  add?: (key: string, value: unknown, ttl?: number) => Promise<boolean>
  cleanup: () => Promise<void>
  /** Stop any timers the store runs. */
  close?: () => void
  delete: (key: string) => Promise<void>
  get: (key: string) => Promise<unknown>
  save: (key: string, value: unknown, ttl?: number) => Promise<void>
  take?: (key: string) => Promise<unknown>
}

/**
 * A store whose `take` is one atomic operation. `somamcp/oauth` requires it: Workers run many
 * isolates at once, so a `get` then `delete` would let a code or refresh token be used twice.
 */
export type AtomicTokenStore = TokenStore & { take: (key: string) => Promise<unknown> }

/** No expiry, as a timestamp. FastMCP's DiskStore writes the same value, so its files and ours agree. */
export const NO_EXPIRY = Number.MAX_SAFE_INTEGER

export const CLEANUP_INTERVAL_MS = 60_000

export const expiresAtFor = (ttl?: number): number => (ttl ? Date.now() + ttl * 1000 : NO_EXPIRY)
