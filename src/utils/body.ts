import type { Either } from "functype"
import { Left, List, Option, Right } from "functype"

const concat = (chunks: List<Uint8Array>, total: number): Uint8Array =>
  chunks.foldLeft({ bytes: new Uint8Array(total), offset: 0 })((acc, chunk) => {
    acc.bytes.set(chunk, acc.offset)
    return { bytes: acc.bytes, offset: acc.offset + chunk.byteLength }
  }).bytes

const readAll = async (
  reader: ReadableStreamDefaultReader<Uint8Array>,
  limit: number,
  chunks: List<Uint8Array>,
  total: number,
): Promise<Option<Uint8Array>> => {
  const { done, value } = await reader.read()
  if (done) return Option(concat(chunks, total))
  const size = total + value.byteLength
  if (size > limit) {
    // Not awaited: on a clone, the cancel settles only once the other branch is done too, and
    // whoever holds that branch may be waiting on this read.
    void reader.cancel().catch(() => {})
    return Option.none()
  }
  return readAll(reader, limit, chunks.add(value), size)
}

/** Why a body gave no text: it is over the limit, or the read failed, such as on a dropped connection. */
export type BodyProblem = "too large" | "unreadable"

/**
 * A request's or response's body as text, unless it is over `limit` bytes or cannot be read.
 * A declared `Content-Length` over the limit is refused without reading.
 */
export const readBounded = async (
  message: Pick<Request | Response, "body" | "headers">,
  limit: number,
): Promise<Either<BodyProblem, string>> => {
  const declared = Option(message.headers.get("content-length")).map(Number)
  if (declared.exists((length) => length > limit)) return Left("too large")
  return Option(message.body).foldAsync<Either<BodyProblem, string>>(
    () => Right(""),
    (body) =>
      // getReader() throws on a locked or consumed stream; keep that inside the chain.
      Promise.resolve()
        .then(() => readAll(body.getReader(), limit, List.empty<Uint8Array>(), 0))
        .then((bytes) => bytes.map((b) => new TextDecoder().decode(b)).toEither<BodyProblem>("too large"))
        .catch(() => Left<BodyProblem, string>("unreadable")),
  )
}

/** The same, for a caller that answers both problems alike. */
export const readBoundedText = async (
  message: Pick<Request | Response, "body" | "headers">,
  limit: number,
): Promise<Option<string>> => (await readBounded(message, limit)).toOption()
