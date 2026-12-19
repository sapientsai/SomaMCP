// Two requests that load one URL at the same moment: the one that fails must not undo the other's answer.
import { Left, Option } from "functype"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { createRecords } from "../../src/oauth/records.js"
import { createRemoteCache } from "../../src/oauth/remoteCache.js"
import { createMemoryStore } from "../../src/oauth/stores/memory.js"

const URL_ = "https://identity.example/keys"
const START = new Date("2026-12-19T00:00:00Z")

beforeEach(() => {
  vi.useFakeTimers({ now: START, toFake: ["Date"] })
})
afterEach(() => {
  vi.useRealTimers()
})

const read = (body: unknown) => Option((body as { keys?: string } | undefined)?.keys)

const setup = () => {
  const records = createRecords(createMemoryStore())
  const asked: Array<(answer: Response) => void> = []
  const warn = vi.fn()
  const cache = createRemoteCache(() => new Promise((resolve) => asked.push(resolve)), records, { warn })
  /** Starts a load, and gives it back once its fetch is out. */
  const start = async (again = false) => {
    const before = asked.length
    const answer = cache.load(URL_, { again, read })
    await vi.waitUntil(() => asked.length > before)
    vi.advanceTimersByTime(5)
    return { answer, respond: (response: Response) => asked[before]?.(response) }
  }
  return { asked, cache, start, warn }
}

describe("a load that fails after another one succeeded", () => {
  it.each([
    ["an outage", 503],
    ["a refusal", 404],
  ])("keeps the newer keys over the ones it started with, after %s", async (_name, status) => {
    const { asked, cache, start } = setup()
    const first = await start()
    first.respond(Response.json({ keys: "old" }))
    await first.answer
    vi.advanceTimersByTime(60_000)

    const [slow, fast] = [await start(true), await start(true)]
    fast.respond(Response.json({ keys: "new" }))
    expect((await fast.answer).orUndefined()).toBe("new")
    slow.respond(new Response("no", { status }))
    expect((await slow.answer).orUndefined()).toBe("new")
    expect((await cache.load(URL_, { again: true, read })).orUndefined()).toBe("new")
    expect(asked).toHaveLength(3)
  })

  it("leaves the first answer ever stored in place", async () => {
    const { cache, start } = setup()
    const [slow, fast] = [await start(), await start()]
    fast.respond(Response.json({ keys: "new" }))
    await fast.answer
    slow.respond(new Response("no", { status: 503 }))
    expect((await slow.answer).orUndefined()).toBe("new")
    expect((await cache.load(URL_, { read })).orUndefined()).toBe("new")
  })
})

describe("a load that fails with nothing newer stored", () => {
  it("falls back on the keys it had, and asks again only after a while", async () => {
    const { asked, cache, start } = setup()
    const first = await start()
    first.respond(Response.json({ keys: "old" }))
    await first.answer
    vi.advanceTimersByTime(60_000)
    const second = await start(true)
    second.respond(new Response("no", { status: 503 }))
    expect((await second.answer).orUndefined()).toBe("old")
    expect((await cache.load(URL_, { again: true, read })).orUndefined()).toBe("old")
    expect(asked).toHaveLength(2)
  })

  it("remembers the failure when there were no keys, also when two fail together", async () => {
    const { asked, cache, start, warn } = setup()
    const both = [await start(), await start()]
    both.forEach(({ respond }) => respond(new Response("no", { status: 503 })))
    const unchecked = Left(expect.objectContaining({ _tag: "AssertionUnchecked" }))
    expect(await Promise.all(both.map(({ answer }) => answer))).toEqual([unchecked, unchecked])
    expect(await cache.load(URL_, { read })).toEqual(unchecked)
    expect(warn).toHaveBeenLastCalledWith(expect.stringContaining("the last try failed a moment ago"))
    expect(asked).toHaveLength(2)
  })
})
