// Encryption at rest for the portable entry: AES-256-GCM under a key derived with HKDF.
//
// FastMCP's format (`somamcp/node`) stretches its secret with scrypt, which Web Crypto lacks
// and which costs tens of milliseconds per cold Worker isolate in plain JavaScript. A Worker
// never has FastMCP data to read, so this format is its own. Its secret is a random key, not a
// password, so HKDF only derives a key from it, and doesn't stretch it.
//
//   s1.<key id>.<iv>.<ciphertext and tag>
//
// `s1` names the format. The key id is 4 bytes of HKDF output under another label, in hex, so
// a value sealed with another key is reported as such, and keys can rotate later. The IV is
// 12 random bytes; the IV and ciphertext are base64url. The record's name is the additional
// authenticated data, so a value copied to another record doesn't open there. Changing any of
// this makes every stored value unreadable: `test/oauth/keyed.test.ts` pins it with a fixed value.
import type { Either } from "functype"
import { Left, Option, Ref, Right, Try } from "functype"

import type { Logger } from "../../types/server.js"
import { fromBase64Url, fromUtf8, randomBytes, toBase64Url, toHex, utf8 } from "../../utils/bytes.js"
import { CORRUPT, createSealedStore, type Sealer } from "./sealed.js"
import type { TokenStore } from "./types.js"

const FORMAT = "s1"
const SALT = "somamcp/oauth/store"
const IV_BYTES = 12

/** The shortest `encryptionKey` the portable entry takes. HKDF doesn't stretch a weak key. */
export const MIN_KEY_LENGTH = 32

type Keys = { readonly aes: CryptoKey; readonly id: string }

const hkdf = async (secret: string, label: string, bytes: number): Promise<Uint8Array<ArrayBuffer>> => {
  const material = await crypto.subtle.importKey("raw", utf8(secret), "HKDF", false, ["deriveBits"])
  const bits = await crypto.subtle.deriveBits(
    { hash: "SHA-256", info: utf8(label), name: "HKDF", salt: utf8(SALT) },
    material,
    bytes * 8,
  )
  return new Uint8Array(bits)
}

const deriveKeys = async (secret: string): Promise<Keys> => ({
  aes: await crypto.subtle.importKey("raw", await hkdf(secret, "aes-256-gcm", 32), "AES-GCM", false, [
    "encrypt",
    "decrypt",
  ]),
  id: toHex(await hkdf(secret, "key id", 4)),
})

/** FastMCP's `<iv>:<tag>:<ciphertext>` in hex, which only `somamcp/node` reads. */
const FASTMCP = /^[0-9a-f]+:[0-9a-f]+:[0-9a-f]+$/

const decrypt = async (keys: Keys, name: string, iv: string, body: string): Promise<Either<string, string>> =>
  // Decoded inside the async function, so bad base64 rejects here instead of throwing past Try.
  (
    await Try.fromPromise(
      (async () =>
        crypto.subtle.decrypt(
          { additionalData: utf8(name), iv: fromBase64Url(iv), name: "AES-GCM" },
          keys.aes,
          fromBase64Url(body),
        ))(),
    )
  ).fold(
    () => Left<string, string>(CORRUPT),
    (plaintext) => Right<string, string>(fromUtf8(new Uint8Array(plaintext))),
  )

export const keyedSealer = (secret: string): Sealer => {
  // Derived on first use, not here: workerd refuses crypto work outside a request.
  const derived = Ref(Option.none<Promise<Keys>>())
  const keys = (): Promise<Keys> =>
    derived.get().getOrElse(() => {
      const made = deriveKeys(secret)
      derived.set(Option(made))
      return made
    })

  return {
    open: async (sealed, name) => {
      if (FASTMCP.test(sealed))
        return Left("it is in FastMCP's format, which only somamcp/node reads (its createEncryptedStore)")
      const parts = sealed.split(".")
      if (parts.length !== 4) return Left(CORRUPT)
      const [format, id, iv, body] = parts as [string, string, string, string]
      if (format !== FORMAT) return Left(CORRUPT)
      const current = await keys()
      if (id !== current.id)
        return Left(`it was sealed with another key (key id ${id}; this key's id is ${current.id})`)
      return decrypt(current, name, iv, body)
    },
    seal: async (plaintext, name) => {
      const current = await keys()
      const iv = randomBytes(IV_BYTES)
      const body = await crypto.subtle.encrypt(
        { additionalData: utf8(name), iv, name: "AES-GCM" },
        current.aes,
        utf8(plaintext),
      )
      return [FORMAT, current.id, toBase64Url(iv), toBase64Url(new Uint8Array(body))].join(".")
    },
  }
}

/** Wraps `inner` so it only ever sees ciphertext in the `s1` format, under `secret`. */
export const createKeyedStore = (
  inner: TokenStore,
  secret: string,
  logger: Pick<Logger, "error"> = console,
): TokenStore => createSealedStore(inner, keyedSealer(secret), logger)
