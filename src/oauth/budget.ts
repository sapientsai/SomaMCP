// A time limit on work this server waits for, such as a token request that fetches from other servers.
import type { Either } from "functype"
import { Left, Ref } from "functype"

/**
 * What `start` answers, or `late`'s answer once `ms` have passed without one. `late` runs only then: the timer
 * is cleared as soon as the work settles.
 *
 * The work gets a signal that aborts when its time is up. Nothing else stops it: what doesn't heed the signal
 * goes on, and its answer is dropped. So check the signal before doing what only an answered request should.
 */
export const within = <E, A>(
  start: (signal: AbortSignal) => Promise<Either<E, A>>,
  ms: number,
  late: () => E,
): Promise<Either<E, A>> =>
  new Promise((resolve, reject) => {
    const controller = new AbortController()
    const work = start(controller.signal)
    const timer = setTimeout(() => {
      // First, because a caller's hook listens to the signal too, and a listener may throw.
      resolve(Left(late()))
      controller.abort(new DOMException(`No answer within ${ms} ms.`, "TimeoutError"))
    }, ms)
    work.finally(() => clearTimeout(timer)).then(resolve, reject)
  })

type Step = { readonly name: string; readonly startedAt: number }

/**
 * Which step some work has reached, and how long each took, to say where it was when it ran out of time.
 * Holds names and times only, so it can go in a log.
 */
export const createSteps = (first: string) => {
  const step = (name: string): Step => ({ name, startedAt: Date.now() })
  const steps = Ref<ReadonlyArray<Step>>([step(first)])
  return {
    /** Ends the step before it. */
    enter: (name: string): void => {
      steps.set([...steps.get(), step(name)])
    },
    /** Such as "accessTokenClaims (7800 ms), after client authentication (200 ms)". */
    toString: (): string => {
      const now = Date.now()
      const timed = steps
        .get()
        .map(({ name, startedAt }, at, all) => `${name} (${(all[at + 1]?.startedAt ?? now) - startedAt} ms)`)
      const before = timed.slice(0, -1)
      return `${timed.at(-1) ?? ""}${before.length > 0 ? `, after ${before.join(", ")}` : ""}`
    },
  }
}

export type Steps = ReturnType<typeof createSteps>

/** What timed work is handed: whether its time is up, and where to say how far it has got. */
export type Run = { readonly signal: AbortSignal; readonly steps: Steps }
