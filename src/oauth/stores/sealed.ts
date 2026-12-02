import type { Either } from "functype"
import { Left, Try } from "functype"

import type { Logger } from "../../types/server.js"
import type { TokenStore } from "./types.js"

/** Turns a value's JSON into ciphertext and back. `open` says why a value doesn't open. */
export type Sealer = {
  readonly open: (sealed: string) => Promise<Either<string, string>>
  readonly seal: (plaintext: string) => Promise<string>
}

/** Why a value doesn't open, when a sealer can say no more. */
export const CORRUPT = "the encryption key changed, or the data is corrupt"

const MARK = Symbol.for("somamcp/oauth/encrypted-store")

/**
 * Whether `store` already encrypts, so the server does not wrap it a second time. That
 * includes FastMCP's own `EncryptedTokenStorage`, should one be passed in.
 */
export const isEncryptedStore = (store: TokenStore): boolean =>
  (store as { [MARK]?: true })[MARK] === true ||
  Object.getPrototypeOf(store)?.constructor?.name === "EncryptedTokenStorage"

/**
 * Wraps `inner` so it only ever sees ciphertext: each value is serialized to JSON and sealed.
 *
 * A value that does not open reads as missing and is logged with the sealer's reason. That
 * almost always means the key changed, which would otherwise sign every user out with nothing
 * in the logs.
 */
export const createSealedStore = (inner: TokenStore, sealer: Sealer, logger: Pick<Logger, "error">): TokenStore => {
  const reveal = async (name: string, stored: unknown): Promise<unknown> => {
    if (stored === null || stored === undefined) return undefined
    const opened = typeof stored === "string" ? await sealer.open(stored) : Left<string, string>(CORRUPT)
    return opened
      .flatMap((json) => Try(() => JSON.parse(json) as unknown).toEither(CORRUPT))
      .fold(
        (reason) => {
          logger.error(`[somamcp/oauth] could not decrypt ${name}: ${reason}`)
          return undefined
        },
        (value) => value,
      )
  }

  const store: TokenStore & { [MARK]: true } = {
    [MARK]: true,
    cleanup: () => inner.cleanup(),
    close: () => inner.close?.(),
    delete: (name) => inner.delete(name),
    get: async (name) => reveal(name, await inner.get(name)),
    save: async (name, value, ttl) => inner.save(name, await sealer.seal(JSON.stringify(value)), ttl),
    take: async (name) => {
      if (inner.take) return reveal(name, await inner.take(name))
      const value = await reveal(name, await inner.get(name))
      await inner.delete(name)
      return value
    },
  }
  return store
}
