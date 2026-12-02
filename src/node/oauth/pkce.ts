// Proof Key for Code Exchange (RFC 7636).
import { randomBytes, sha256, toBase64Url } from "../../utils/bytes.js"
import { sameSecret } from "./secrets.js"

export type PkceMethod = "S256" | "plain"

export const isPkceMethod = (method: string): method is PkceMethod => method === "S256" || method === "plain"

/** `BASE64URL(SHA256(verifier))`, RFC 7636 §4.2. */
export const s256 = async (verifier: string): Promise<string> => toBase64Url(await sha256(verifier))

/** A fresh 128-character verifier (the RFC's maximum) and its S256 challenge. */
export const createPkcePair = async (): Promise<{ challenge: string; verifier: string }> => {
  const verifier = toBase64Url(randomBytes(96))
  return { challenge: await s256(verifier), verifier }
}

/** Whether `verifier` answers `challenge`. Unknown methods and empty values never do. */
export const verifiesChallenge = async (verifier: string, challenge: string, method: string): Promise<boolean> => {
  if (verifier === "" || challenge === "") return false
  if (method === "S256") return sameSecret(await s256(verifier), challenge)
  if (method === "plain") return sameSecret(verifier, challenge)
  return false
}
