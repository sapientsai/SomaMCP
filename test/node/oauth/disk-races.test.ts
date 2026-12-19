// The disk store when something saves a key between another caller's read of it and what that caller does next.
import { mkdtemp, readdir, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { createDiskStore } from "../../../src/node/oauth/stores/disk.js"

/** Runs once, after the next read of a file and before its reader goes on. */
const between = vi.hoisted((): { now: (() => Promise<void>) | undefined } => ({ now: undefined }))
const links = vi.hoisted(() => ({ supported: true }))

vi.mock("node:fs/promises", async (original) => {
  const actual = await original<typeof import("node:fs/promises")>()
  return {
    ...actual,
    link: (...args: Parameters<typeof actual.link>) =>
      links.supported
        ? actual.link(...args)
        : Promise.reject(Object.assign(new Error("no links"), { code: "ENOTSUP" })),
    readFile: async (...args: Parameters<typeof actual.readFile>) => {
      const text = await actual.readFile(...args)
      const then = between.now
      between.now = undefined
      await then?.()
      return text
    },
  }
})

const START = 1_000_000
const at = { directory: "" }
const stores: Array<ReturnType<typeof createDiskStore>> = []
const open = () => {
  const store = createDiskStore({ directory: at.directory, logger: { error: vi.fn() } })
  stores.push(store)
  return store
}

beforeEach(async () => {
  vi.useFakeTimers({ now: START, toFake: ["Date"] })
  at.directory = await mkdtemp(join(tmpdir(), "somamcp-races-"))
})
afterEach(async () => {
  stores.splice(0).forEach((store) => store.close?.())
  between.now = undefined
  links.supported = true
  vi.useRealTimers()
  await rm(at.directory, { force: true, recursive: true })
})

describe("a key saved anew while its expired entry is being cleared", () => {
  it.each<[string, (store: ReturnType<typeof createDiskStore>) => Promise<unknown>]>([
    ["get", (store) => store.get("revoked:pat")],
    ["cleanup", (store) => store.cleanup()],
  ])("survives %s", async (_name, clear) => {
    const [ours, theirs] = [open(), open()]
    await ours.save("revoked:pat", "old", 1)
    vi.setSystemTime(START + 5_000)
    between.now = () => theirs.save("revoked:pat", "new", 3_600)
    await clear(ours)
    expect(await ours.get("revoked:pat")).toBe("new")
    expect(await readdir(at.directory)).toEqual(["revoked_pat.json"])
  })

  it("goes back by a rename where the disk has no hard links", async () => {
    links.supported = false
    const [store, other] = [open(), open()]
    await store.save("k", "old", 1)
    vi.setSystemTime(START + 5_000)
    between.now = () => other.save("k", "new", 3_600)
    await store.cleanup()
    expect(await store.get("k")).toBe("new")
    expect(await readdir(at.directory)).toEqual(["k.json"])
  })

  it("gives way to one saved later still", async () => {
    const [store, other] = [open(), open()]
    await store.save("k", "old", 1)
    vi.setSystemTime(START + 5_000)
    between.now = async () => {
      await other.save("k", "new", 3_600)
      between.now = () => other.save("k", "newest", 3_600)
    }
    await store.cleanup()
    expect(await store.get("k")).toBe("newest")
    expect(await readdir(at.directory)).toEqual(["k.json"])
  })

  it.each<[string, (store: ReturnType<typeof createDiskStore>) => Promise<unknown> | undefined, unknown, unknown]>([
    ["read", (store) => store.get("k"), "new", "new"],
    ["taken", (store) => store.take?.("k"), "new", undefined],
    ["deleted", (store) => Promise.resolve(store.delete("k")), undefined, undefined],
    ["added", (store) => store.add?.("k", "mine", 3_600), false, "new"],
  ])("is there to be %s by the same store while the cleanup has it aside", async (_name, call, answer, left) => {
    const [store, other] = [open(), open()]
    await store.save("k", "old", 1)
    vi.setSystemTime(START + 5_000)
    const called: Array<Promise<unknown> | undefined> = []
    between.now = async () => {
      await other.save("k", "new", 3_600)
      // The second look, with the new file under a private name.
      between.now = async () => {
        called.push(call(store))
        await new Promise((resolve) => setTimeout(resolve, 20))
      }
    }
    await store.cleanup()
    expect(await Promise.all(called)).toEqual([answer])
    expect(await store.get("k")).toBe(left)
  })

  it("is cleared by the cleanup when nothing new took its place, and hidden until then", async () => {
    const store = open()
    await store.save("k", "old", 1)
    vi.setSystemTime(START + 5_000)
    expect(await store.get("k")).toBeUndefined()
    await store.cleanup()
    expect(await readdir(at.directory)).toEqual([])
  })
})
