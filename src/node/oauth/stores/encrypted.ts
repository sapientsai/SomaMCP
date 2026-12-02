import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from "node:crypto"

import { Left, Right, Try } from "functype"

import { CORRUPT, createSealedStore, type Sealer } from "../../../oauth/stores/sealed.js"
import type { TokenStore } from "../../../oauth/stores/types.js"
import type { Logger } from "../../../types/server.js"

export { isEncryptedStore } from "../../../oauth/stores/sealed.js"

/**
 * The scrypt salt for the encryption key. It is FastMCP's: change it and nothing either
 * server stored can be read again.
 */
const KEY_SALT = "fastmcp-oauth-proxy-salt"
const CIPHER = "aes-256-gcm"
const IV_BYTES = 16
const TAG_BYTES = 16

/** FastMCP's format: `"<iv>:<auth tag>:<ciphertext>"`, all hex, under `scrypt(secret, salt, 32)`. */
const fastMcpSealer = (secret: string): Sealer => {
  const key = scryptSync(secret, Buffer.from(KEY_SALT), 32)
  return {
    open: (sealed) => {
      const parts = sealed.split(":")
      if (parts.length !== 3) return Promise.resolve(Left(CORRUPT))
      const [iv, tag, ciphertext] = parts.map((part) => Buffer.from(part, "hex")) as [Buffer, Buffer, Buffer]
      return Promise.resolve(
        Try(() => {
          const decipher = createDecipheriv(CIPHER, key, iv, { authTagLength: TAG_BYTES })
          decipher.setAuthTag(tag)
          return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8")
        }).fold(
          () => Left<string, string>(CORRUPT),
          (plaintext) => Right<string, string>(plaintext),
        ),
      )
    },
    seal: (plaintext) => {
      const iv = randomBytes(IV_BYTES)
      const cipher = createCipheriv(CIPHER, key, iv, { authTagLength: TAG_BYTES })
      const ciphertext = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()])
      return Promise.resolve([iv, cipher.getAuthTag(), ciphertext].map((part) => part.toString("hex")).join(":"))
    },
  }
}

/**
 * Wraps `inner` so it only ever sees ciphertext. Each value is serialized to JSON and
 * sealed with AES-256-GCM (16-byte IV, 16-byte tag) under `scrypt(secret, salt, 32)`. This
 * is the format FastMCP's `EncryptedTokenStorage` uses, so somamcp reads what FastMCP wrote.
 *
 * A value that does not open reads as missing and is logged. That almost always means the
 * secret changed, which would otherwise sign every user out with nothing in the logs.
 */
export const createEncryptedStore = (
  inner: TokenStore,
  secret: string,
  logger: Pick<Logger, "error"> = console,
): TokenStore => createSealedStore(inner, fastMcpSealer(secret), logger)
