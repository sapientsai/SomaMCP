// Fetching JSON that a client or an issuer publishes: a client ID metadata document, or a key set.
//
// Whoever runs the URL decides what it answers, so the fetch is bounded: no redirects, a time limit on
// the whole of it, and a size limit that stops the read. Which URLs may be fetched is the caller's rule.
import type { Either } from "functype"
import { Left, Option, Right, Try } from "functype"

import { readBounded } from "../utils/body.js"
import { within } from "./budget.js"

export type Fetch = (url: string, init: RequestInit) => Promise<Response>

export type RemoteJson = {
  readonly body: unknown
  /** What its `Cache-Control` allows, in seconds; none when it says nothing. 0 for `no-store` and `no-cache`. */
  readonly maxAge: Option<number>
}

export type RemoteProblem =
  /** It couldn't be reached, or answered with something other than 200. `transient` when trying again may help. */
  | { readonly _tag: "NotRetrieved"; readonly reason: string; readonly transient: boolean }
  /** It answered, and what it answered can't be used. */
  | { readonly _tag: "Unusable"; readonly reason: string }

/** The JWT bearer grant may fetch four of these, and Claude waits 10 seconds for an answer. */
const TIMEOUT_MS = 2_000

const notRetrieved = (reason: string, transient: boolean): Either<RemoteProblem, RemoteJson> =>
  Left({ _tag: "NotRetrieved", reason, transient })

const maxAgeOf = (response: Response): Option<number> => {
  const header = response.headers.get("cache-control") ?? ""
  if (/(?:^|,)\s*(?:no-store|no-cache)\b/i.test(header)) return Option(0)
  return Option(/(?:^|,)\s*max-age=(\d+)/i.exec(header)?.[1]).map(Number)
}

/** Lets go of a body nobody will read. */
const discard = (response: Response): void => void response.body?.cancel().catch(() => {})

const read = async (response: Response, maxBytes: number): Promise<Either<RemoteProblem, RemoteJson>> => {
  if (response.status !== 200) {
    discard(response)
    const transient = response.status >= 500 || response.status === 429 || response.status === 408
    return notRetrieved(`it answered with status ${response.status}`, transient)
  }
  return (await readBounded(response, maxBytes)).fold(
    (problem) => {
      // Cut off partway, which says nothing about the document.
      if (problem === "unreadable") return notRetrieved("the connection dropped", true)
      // One refused for the length it declares was never read.
      discard(response)
      return Left<RemoteProblem, RemoteJson>({ _tag: "Unusable", reason: `it is over ${maxBytes} bytes` })
    },
    (text) =>
      Try(() => JSON.parse(text) as unknown).fold(
        () => Left<RemoteProblem, RemoteJson>({ _tag: "Unusable", reason: "it is not JSON" }),
        (body) => Right<RemoteProblem, RemoteJson>({ body, maxAge: maxAgeOf(response) }),
      ),
  )
}

/** The JSON at `url`, or why there is none. Never rejects. */
export const fetchJson = (
  fetch: Fetch,
  url: string,
  maxBytes: number,
  timeoutMs = TIMEOUT_MS,
): Promise<Either<RemoteProblem, RemoteJson>> => {
  const ask = async (signal: AbortSignal): Promise<Either<RemoteProblem, RemoteJson>> =>
    (
      await Try.fromPromise(
        Promise.resolve()
          .then(() => fetch(url, { headers: { Accept: "application/json" }, redirect: "manual", signal }))
          .then((response) => read(response, maxBytes)),
      )
    ).fold(
      () => notRetrieved("it could not be reached", true),
      (result) => result,
    )
  // Timed as well as aborted: a custom fetch may not heed the signal, and the limit must cover the body too.
  return within<RemoteProblem, RemoteJson>(ask, timeoutMs, () => ({
    _tag: "NotRetrieved",
    reason: "it took too long",
    transient: true,
  }))
}
