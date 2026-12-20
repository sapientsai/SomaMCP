// Time limits: what one says once it is up, and that nothing is left of it when the work was in time.
import type { Either } from "functype"
import { Left, Right } from "functype"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { createSteps, within } from "../../src/oauth/budget.js"
import { fetchJson } from "../../src/oauth/remote.js"

beforeEach(() => {
  vi.useFakeTimers()
})
afterEach(() => {
  vi.useRealTimers()
})

const never = () => new Promise<never>(() => {})

describe("within", () => {
  it.each([
    ["an answer", Right<string, number>(1)],
    ["a failure", Left<string, number>("refused")],
  ])("passes on %s in time, clears its timer and never calls late", async (_name, answer) => {
    const late = vi.fn(() => "late")
    expect(await within(() => Promise.resolve(answer), 100, late)).toEqual(answer)
    expect(vi.getTimerCount()).toBe(0)
    await vi.advanceTimersByTimeAsync(1_000)
    expect(late).not.toHaveBeenCalled()
  })

  it("passes on a rejection, and clears its timer", async () => {
    const late = vi.fn(() => "late")
    await expect(within(() => Promise.reject(new Error("down")), 100, late)).rejects.toThrow("down")
    expect(vi.getTimerCount()).toBe(0)
    expect(late).not.toHaveBeenCalled()
  })

  it("answers late once when the time is up, and drops what the work says after that", async () => {
    const late = vi.fn(() => "late")
    const slow = Promise.withResolvers<Either<string, number>>()
    const signals: AbortSignal[] = []
    const answer = within(
      (signal) => {
        signals.push(signal)
        return slow.promise
      },
      100,
      late,
    )
    await vi.advanceTimersByTimeAsync(99)
    expect(signals[0]?.aborted).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    expect(signals[0]?.aborted).toBe(true)
    // A rejection nobody handled would fail the run.
    slow.reject(new Error("too late to matter"))
    expect(await answer).toEqual(Left("late"))
    expect(late).toHaveBeenCalledOnce()
  })

  it("answers before it aborts, so a listener that throws can't cost the client its answer", async () => {
    const abortedYet: boolean[] = []
    const answer = within(
      (signal) => {
        signal.addEventListener("abort", () => abortedYet.push(signal.aborted))
        return never()
      },
      100,
      () => {
        abortedYet.push(false)
        return "late"
      },
    )
    await vi.advanceTimersByTimeAsync(100)
    expect(await answer).toEqual(Left("late"))
    expect(abortedYet).toEqual([false, true])
  })
})

describe("createSteps", () => {
  it("says which step is running, and how long each took", () => {
    const steps = createSteps("one")
    vi.advanceTimersByTime(20)
    expect(steps.toString()).toBe("one (20 ms)")
    steps.enter("two")
    vi.advanceTimersByTime(5)
    steps.enter("three")
    vi.advanceTimersByTime(700)
    expect(steps.toString()).toBe("three (700 ms), after one (20 ms), two (5 ms)")
  })
})

describe("fetchJson", () => {
  const URL_ = "https://keys.test/jwks"
  const asked = (answer: () => Promise<Response>) => {
    const signals: AbortSignal[] = []
    const result = fetchJson(
      (_url, { signal }) => {
        if (signal) signals.push(signal)
        return answer()
      },
      URL_,
      1_000,
      50,
    )
    return { result, signals }
  }

  it.each([
    ["answers", () => Promise.resolve(Response.json({ keys: [] })), "Right"],
    ["answers with an error", () => Promise.resolve(new Response("no", { status: 500 })), "Left"],
    ["can't be reached", () => Promise.reject(new Error("refused")), "Left"],
  ])("leaves no timer, and never aborts, when the host %s in time", async (_name, answer, tag) => {
    const { result, signals } = asked(answer)
    expect((await result)._tag).toBe(tag)
    expect(vi.getTimerCount()).toBe(0)
    await vi.advanceTimersByTimeAsync(1_000)
    expect(signals.map(({ aborted }) => aborted)).toEqual([false])
  })

  it("lets go of a body it refuses for the length it declares", async () => {
    const cancel = vi.fn()
    const body = new ReadableStream({ cancel })
    const { result } = asked(() => Promise.resolve(new Response(body, { headers: { "content-length": "5000" } })))
    expect(await result).toEqual(Left({ _tag: "Unusable", reason: "it is over 1000 bytes" }))
    expect(cancel).toHaveBeenCalledOnce()
  })

  it.each([
    ["the host never answers", never],
    ["the body never ends", () => Promise.resolve(new Response(new ReadableStream()))],
  ])("gives up and aborts when %s, even if the fetch ignores its signal", async (_name, answer) => {
    const { result, signals } = asked(answer)
    await vi.advanceTimersByTimeAsync(50)
    expect(await result).toEqual(Left({ _tag: "NotRetrieved", reason: "it took too long", transient: true }))
    expect(signals.map(({ reason }) => (reason as Error).name)).toEqual(["TimeoutError"])
  })

  it("says it took too long, and not that the host was unreachable, when the fetch heeds its signal", async () => {
    const result = fetchJson(
      (_url, { signal }) =>
        new Promise((_resolve, reject) => signal?.addEventListener("abort", () => reject(signal.reason as Error))),
      URL_,
      1_000,
      50,
    )
    await vi.advanceTimersByTimeAsync(50)
    expect(await result).toEqual(Left({ _tag: "NotRetrieved", reason: "it took too long", transient: true }))
  })
})
