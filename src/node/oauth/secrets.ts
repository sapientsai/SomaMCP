import { randomBytes, toBase64Url, toHex, utf8 } from "../../utils/bytes.js"

/** `bytes` random bytes as base64url: for codes, transaction ids, and keys. */
export const randomToken = (bytes = 32): string => toBase64Url(randomBytes(bytes))

/** `bytes` random bytes as hex: for client ids and generated secrets. */
export const randomHex = (bytes = 32): string => toHex(randomBytes(bytes))

/**
 * Compare two secrets without leaking, through timing, how much of them matched. Strings
 * of different byte lengths are unequal at once; only their length can leak, never content.
 * Every byte is compared, with no early exit. (`crypto.subtle.timingSafeEqual` exists only
 * in workerd, so this is plain code.)
 */
export const sameSecret = (a: string, b: string): boolean => {
  const left = utf8(a)
  const right = utf8(b)
  return left.length === right.length && left.reduce((diff, byte, i) => diff | (byte ^ (right[i] ?? 0)), 0) === 0
}
