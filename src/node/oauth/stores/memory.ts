import { createMemoryStore as createPortableMemoryStore } from "../../../oauth/stores/memory.js"
import { CLEANUP_INTERVAL_MS, type TokenStore } from "../../../oauth/stores/types.js"
import { background } from "../background.js"

/** A store in this process's memory, swept for expired entries every `cleanupIntervalMs`. Lost on restart. */
export const createMemoryStore = (cleanupIntervalMs = CLEANUP_INTERVAL_MS): TokenStore => {
  const store = createPortableMemoryStore()
  const stop = background(cleanupIntervalMs, () => void store.cleanup())
  return {
    ...store,
    close: () => {
      stop()
      store.close?.()
    },
  }
}
