// A time limit on work this server waits for, such as a token request that fetches from other servers.
import type { Either } from "functype"
import { Left } from "functype"

/**
 * `work`'s answer, or `late` once `ms` have passed without one. What `work` still does after that goes on,
 * and its answer is dropped. Nothing waits on a timer: the runtime's own, unref'd, does the counting.
 */
export const within = <E, A>(work: Promise<Either<E, A>>, ms: number, late: () => E): Promise<Either<E, A>> => {
  const signal = AbortSignal.timeout(ms)
  const timedOut = new Promise<Either<E, A>>((resolve) => {
    signal.addEventListener("abort", () => resolve(Left(late())), { once: true })
  })
  return Promise.race([work, timedOut])
}
