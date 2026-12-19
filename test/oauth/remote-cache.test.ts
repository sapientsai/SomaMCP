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
  const inner = createMemoryStore()
  /** Runs once, before the next call of the store that touches a key with this prefix. */
  const before: { prefix: string; run: () => Promise<unknown> } = { prefix: "", run: () => Promise.resolve() }
  const reached = async (key: string) => {
    if (before.prefix === "" || !key.startsWith(before.prefix)) return
    before.prefix = ""
    await before.run()
  }
  const records = createRecords({
    ...inner,
    get: (key) => reached(key).then(() => inner.get(key)),
    save: (key, value, ttl) => reached(key).then(() => inner.save(key, value, ttl)),
  })
  const asked: Array<(answer: Response) => void> = []
  const warn = vi.fn()
  const cache = createRemoteCache(() => new Promise((resolve) => asked.push(resolve)), records, { warn })
  /** Starts a load, and gives it back once its fetch is out. */
  const start = async (again = false) => {
    const sent = asked.length
    const answer = cache.load(URL_, { again, read })
    await vi.waitUntil(() => asked.length > sent)
    vi.advanceTimersByTime(5)
    return { answer, respond: (response: Response) => asked[sent]?.(response) }
  }
  /** Loads `keys` from the host, which must not be asked already. */
  const fetched = async (keys: string, again = false) => {
    const load = await start(again)
    load.respond(Response.json({ keys }))
    return load.answer
  }
  const interrupt = (prefix: string, run: () => Promise<unknown>) => Object.assign(before, { prefix, run })
  return { asked, cache, fetched, interrupt, start, warn }
}

const UNCHECKED = Left(expect.objectContaining({ _tag: "AssertionUnchecked" }))
/** Past the ten minutes an answer that doesn't say is fresh for, and inside the hour it can serve after that. */
const STALE_BY = 601_000
const down = () => new Response("down", { status: 503 })
const gone = () => new Response("gone", { status: 404 })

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

describe("two answers for one URL", () => {
  it("keep what the later fetch brought when the earlier one ends last", async () => {
    const { cache, start } = setup()
    const [earlier, later] = [await start(), await start()]
    later.respond(Response.json({ keys: "new" }))
    await later.answer
    earlier.respond(Response.json({ keys: "old" }))
    await earlier.answer
    expect((await cache.load(URL_, { read })).orUndefined()).toBe("new")
  })

  it("keep nothing when the later fetch was told that the answer is gone", async () => {
    const { asked, cache, start } = setup()
    const [earlier, later] = [await start(), await start()]
    later.respond(gone())
    expect(await later.answer).toEqual(UNCHECKED)
    earlier.respond(Response.json({ keys: "old" }))
    await earlier.answer
    expect(await cache.load(URL_, { read })).toEqual(UNCHECKED)
    expect(asked).toHaveLength(2)
  })
})

describe("a host that says its answer is gone", () => {
  it("stops the stale copy from serving, also through a later outage, until there is a new one", async () => {
    const { cache, fetched, start } = setup()
    await fetched("old")
    vi.advanceTimersByTime(STALE_BY)
    const refused = await start()
    refused.respond(gone())
    expect(await refused.answer).toEqual(UNCHECKED)
    expect(await cache.load(URL_, { read })).toEqual(UNCHECKED)
    vi.advanceTimersByTime(11_000)
    const out = await start()
    out.respond(down())
    expect(await out.answer).toEqual(UNCHECKED)
    vi.advanceTimersByTime(11_000)
    expect((await fetched("new")).orUndefined()).toBe("new")
    vi.advanceTimersByTime(STALE_BY)
    const again = await start()
    again.respond(down())
    expect((await again.answer).orUndefined()).toBe("new")
  })

  it("doesn't take away an answer stored at the last moment before that is noted", async () => {
    const { cache, fetched, interrupt, start } = setup()
    await fetched("old")
    vi.advanceTimersByTime(STALE_BY)
    const [slow, fast] = [await start(), await start()]
    interrupt("remote-gone:", () => {
      fast.respond(Response.json({ keys: "new" }))
      return fast.answer
    })
    slow.respond(gone())
    await slow.answer
    expect((await cache.load(URL_, { read })).orUndefined()).toBe("new")
    vi.advanceTimersByTime(STALE_BY)
    const later = await start()
    later.respond(down())
    expect((await later.answer).orUndefined()).toBe("new")
  })

  it("isn't overruled by a request that had read the stale copy already", async () => {
    const { cache, fetched, interrupt, start } = setup()
    await fetched("old")
    vi.advanceTimersByTime(STALE_BY)
    const refused = await start()
    interrupt("remote-failed:", () => {
      refused.respond(gone())
      return refused.answer
    })
    expect(await cache.load(URL_, { read })).toEqual(UNCHECKED)
  })

  it("leaves a copy that is still fresh alone", async () => {
    const { cache, fetched, start } = setup()
    await fetched("old")
    vi.advanceTimersByTime(60_000)
    const probing = await start(true)
    probing.respond(gone())
    expect((await probing.answer).orUndefined()).toBe("old")
    expect((await cache.load(URL_, { read })).orUndefined()).toBe("old")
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
    expect(await Promise.all(both.map(({ answer }) => answer))).toEqual([UNCHECKED, UNCHECKED])
    expect(await cache.load(URL_, { read })).toEqual(UNCHECKED)
    expect(warn).toHaveBeenLastCalledWith(expect.stringContaining("the last try failed a moment ago"))
    expect(asked).toHaveLength(2)
  })
})
