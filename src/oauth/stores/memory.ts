import type { Option } from "functype"
import { Map, Ref, Tuple } from "functype"

import { type AtomicTokenStore, CLEANUP_INTERVAL_MS, expiresAtFor } from "./types.js"

type Slot = { expiresAt: number; value: unknown }

/**
 * A store in this process's memory. Everything in it is lost on restart, and on Workers each
 * isolate has its own. It runs no timer, so it can be made at a Worker's module scope: expired
 * entries are never returned, and are swept on a write at most once a minute.
 */
export const createMemoryStore = (): AtomicTokenStore => {
  const slots = Ref(Map.empty<string, Slot>())
  const lastSweep = Ref(0)
  const forget = (key: string): void => slots.set(slots.get().remove(key))
  const live = (key: string): Option<Slot> =>
    slots
      .get()
      .get(key)
      .filter((slot) => slot.expiresAt >= Date.now())

  const put = (key: string, value: unknown, ttl?: number): void =>
    slots.set(slots.get().add(Tuple<[string, Slot]>([key, { expiresAt: expiresAtFor(ttl), value }])))

  const cleanup = (): Promise<void> => {
    const now = Date.now()
    lastSweep.set(now)
    slots.set(Map([...slots.get()].filter(([, slot]) => slot.expiresAt >= now)))
    return Promise.resolve()
  }

  const get = (key: string): Promise<unknown> => {
    const slot = live(key)
    if (slot.isNone()) forget(key)
    return Promise.resolve(slot.map((s) => s.value).orUndefined())
  }

  const save = async (key: string, value: unknown, ttl?: number): Promise<void> => {
    if (Date.now() - lastSweep.get() >= CLEANUP_INTERVAL_MS) await cleanup()
    put(key, value, ttl)
  }

  return {
    // The check and the write happen in one synchronous step, after any sweep.
    add: async (key, value, ttl) => {
      if (Date.now() - lastSweep.get() >= CLEANUP_INTERVAL_MS) await cleanup()
      if (live(key).isSome()) return false
      put(key, value, ttl)
      return true
    },
    cleanup,
    close: () => slots.set(Map.empty()),
    delete: (key) => {
      forget(key)
      return Promise.resolve()
    },
    get,
    save,
    // The read and the removal happen in one synchronous step, so no other caller can see the value in between.
    take: (key) => {
      const slot = live(key)
      forget(key)
      return Promise.resolve(slot.map((s) => s.value).orUndefined())
    },
  }
}
