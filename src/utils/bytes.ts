// Bytes and their text encodings, with web standards only (no `Buffer`), so they run on Workers.

// String.fromCharCode takes its bytes as arguments, so convert in slices that stay
// well under the engines' argument limits.
const CHUNK = 0x8000

const encoder = new TextEncoder()
const decoder = new TextDecoder()

export const utf8 = (text: string): Uint8Array<ArrayBuffer> => encoder.encode(text)

/** UTF-8 to text. Invalid sequences become U+FFFD, as `Buffer` did. */
export const fromUtf8 = (bytes: Uint8Array): string => decoder.decode(bytes)

export const toBase64 = (bytes: Uint8Array): string =>
  btoa(
    Array.from({ length: Math.ceil(bytes.length / CHUNK) }, (_, i) =>
      String.fromCharCode(...bytes.subarray(i * CHUNK, (i + 1) * CHUNK)),
    ).join(""),
  )

/** Base64url without padding (RFC 4648 §5), as JWTs and PKCE use it. */
export const toBase64Url = (bytes: Uint8Array): string =>
  toBase64(bytes).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")

/** Throws on text that isn't base64: wrap the call in `Try`. */
export const fromBase64 = (text: string): Uint8Array<ArrayBuffer> =>
  Uint8Array.from(atob(text), (char) => char.charCodeAt(0))

/** Base64url, padded or not. It also reads plain base64. Throws on anything else. */
export const fromBase64Url = (text: string): Uint8Array<ArrayBuffer> => {
  const plain = text.replace(/-/g, "+").replace(/_/g, "/")
  return fromBase64(plain.padEnd(Math.ceil(plain.length / 4) * 4, "="))
}

export const toHex = (bytes: Uint8Array): string =>
  Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("")

export const randomBytes = (length: number): Uint8Array<ArrayBuffer> => crypto.getRandomValues(new Uint8Array(length))

/** SHA-256 of `text`'s UTF-8 bytes. */
export const sha256 = async (text: string): Promise<Uint8Array<ArrayBuffer>> =>
  new Uint8Array(await crypto.subtle.digest("SHA-256", utf8(text)))
