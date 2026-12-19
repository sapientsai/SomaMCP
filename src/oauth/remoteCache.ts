// What other servers publish and this one checks signatures with: key sets, and the documents that name them.
//
// Kept in the store, because Worker isolates share no memory, and for as long as the answer's `Cache-Control`
// allows, within an hour: a key its owner withdrew must stop working soon.
import type { Either } from "functype"
import { Left, type Option, Right, Try } from "functype"

import type { Logger } from "../types/server.js"
import { OAuthError as Errors, type OAuthError } from "./errors.js"
import type { Records, RemoteRecord } from "./records.js"
import { type Fetch, fetchJson, type RemoteProblem } from "./remote.js"

const MAX_BYTES = 64 * 1024

/** In seconds: how long an answer counts as fresh. `least` holds even for `no-store`, or each sign-in would fetch. */
const FRESH = { least: 60, most: 3_600, unsaid: 600 } as const

/** How long past that it still serves, while its server can't be reached. */
const STALE = 3_600

/** How long a failed fetch is remembered. Requests that come while the first is still asking each ask too. */
const RETRY = 10

/** How old an answer must be before `again` fetches anew. Requests at the same moment may each do so. */
const AGAIN = 30

export type LoadOptions<A> = {
  /** Fetch even when there is a fresh copy, such as for a key it lacks, if that copy is over 30 seconds old. */
  readonly again?: boolean
  /** The answer as the caller needs it, or none when it can't be used. */
  readonly read: (body: unknown) => Option<A>
  readonly timeoutMs?: number
}

const inSeconds = (seconds: number): Date => new Date(Date.now() + seconds * 1000)

const longAgo = (at: Date, seconds: number): boolean => Date.now() - at.getTime() >= seconds * 1000

export const createRemoteCache = (fetch: Fetch, records: Records, logger: Pick<Logger, "warn">) => {
  const loadKept = async <A>(
    url: string,
    { again = false, read, timeoutMs }: LoadOptions<A>,
  ): Promise<Either<OAuthError, A>> => {
    const readable = (record: RemoteRecord) => read(record.body).map((value) => ({ record, value }))
    const isFresh = (record: RemoteRecord): boolean => record.freshUntil.getTime() > Date.now()

    const last = (await records.remote.find(url)).flatMap(readable)
    const usable = last.filter(({ record }) => isFresh(record) && !(again && longAgo(record.askedAt, AGAIN)))

    const unavailable = (reason: string): Either<OAuthError, A> => {
      logger.warn(`[somamcp/oauth] could not use what ${url} answers: ${reason}.`)
      return Left(Errors.assertionUnchecked())
    }

    /** Whether a fetch failed too recently to ask again. A fresh copy can wait longer than a missing one. */
    const failedJustNow = async (): Promise<boolean> =>
      (await records.remoteFailures.find(url)).exists(
        (failedAt) => !longAgo(failedAt, last.exists(({ record }) => isFresh(record)) ? AGAIN : RETRY),
      )

    const failed = async (problem: RemoteProblem): Promise<Either<OAuthError, A>> => {
      await records.remoteFailures.save(url, AGAIN)
      // Looked up again: another request may have had an answer while this one waited.
      const kept = await records.remote.find(url)
      const passing = problem._tag === "NotRetrieved" && problem.transient
      return (
        kept
          // Anyone can name a made-up key and bring on a fetch, so a bad answer to one can't push out fresh keys.
          .filter((record) => passing || isFresh(record))
          .flatMap(readable)
          .foldAsync<Either<OAuthError, A>>(
            async () => {
              if (kept.isSome()) await records.remote.delete(url)
              return unavailable(problem.reason)
            },
            // An outage at the other server doesn't stop sign-ins that its last answer still covers.
            ({ value }) => {
              logger.warn(`[somamcp/oauth] could not fetch ${url} again (${problem.reason}); using the last answer.`)
              return Promise.resolve(Right(value))
            },
          )
      )
    }

    const fetchNow = async (): Promise<Either<OAuthError, A>> =>
      (await fetchJson(fetch, url, MAX_BYTES, timeoutMs)).foldAsync<Either<OAuthError, A>>(failed, ({ body, maxAge }) =>
        read(body).foldAsync<Either<OAuthError, A>>(
          () => failed({ _tag: "Unusable", reason: "it is not what was expected there" }),
          async (value) => {
            const fresh = Math.min(
              Math.max(
                maxAge.getOrElse(() => FRESH.unsaid),
                FRESH.least,
              ),
              FRESH.most,
            )
            await records.remote.save({
              askedAt: new Date(),
              body,
              freshUntil: inSeconds(fresh),
              keepUntil: inSeconds(fresh + STALE),
              url,
            })
            return Right(value)
          },
        ),
      )

    if (usable.isSome()) return usable.map(({ value }) => value).toEither(Errors.assertionUnchecked())
    if (!(await failedJustNow())) return fetchNow()
    return last.fold(
      () => unavailable("the last try failed a moment ago"),
      ({ value }) => Right<OAuthError, A>(value),
    )
  }

  /**
   * What `url` answers, from the store while it is fresh. The caller has checked that it may be fetched. Never
   * rejects: a store that fails makes it unavailable, as a host that fails does.
   */
  const load = async <A>(url: string, options: LoadOptions<A>): Promise<Either<OAuthError, A>> =>
    (await Try.fromPromise(loadKept(url, options))).fold(
      (error) => {
        logger.warn(`[somamcp/oauth] the store failed while looking up ${url}:`, error)
        return Left<OAuthError, A>(Errors.assertionUnchecked())
      },
      (answer) => answer,
    )

  return { load }
}

export type RemoteCache = ReturnType<typeof createRemoteCache>
