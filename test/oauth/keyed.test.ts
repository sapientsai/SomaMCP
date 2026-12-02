// The portable entry's store encryption (`s1`), checked against Node's own HKDF and AES-GCM,
// so the format is what stores/keyed.ts documents and not only what it round-trips.
import { createDecipheriv, hkdfSync } from "node:crypto"

import { describe, expect, it } from "vitest"

import { createKeyedStore } from "../../src/oauth/stores/keyed.js"
import { createMemoryStore } from "../../src/oauth/stores/memory.js"

const SECRET = "k".repeat(32)
const SALT = "somamcp/oauth/store"

/**
 * Sealed by Node with this secret, a fixed IV and the record name "k" as additional data,
 * holding {"pinned":true}. Never change it.
 */
const PINNED = "s1.82ab39e6.BwcHBwcHBwcHBwcH.GNEgaQveLAIkjcIeBW78irLGUGeUDedhvpESNslm-w"

const setup = (secret = SECRET) => {
  const inner = createMemoryStore()
  const errors: string[] = []
  const store = createKeyedStore(inner, secret, { error: (message: unknown) => void errors.push(String(message)) })
  return { errors, inner, store }
}

describe("the s1 store format", () => {
  it("round-trips a value, and its inner store sees only s1 ciphertext", async () => {
    const { inner, store } = setup()
    await store.save("k", { a: 1 })
    expect(await store.get("k")).toEqual({ a: 1 })
    expect(await inner.get("k")).toMatch(/^s1\.[0-9a-f]{8}\.[A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]+$/)
  })

  it("opens a value Node sealed, so the format can't drift", async () => {
    const { inner, store } = setup()
    await inner.save("k", PINNED)
    expect(await store.get("k")).toEqual({ pinned: true })
  })

  it("seals what Node's HKDF and AES-GCM open", async () => {
    const { inner, store } = setup()
    await store.save("k", { b: 2 })
    const [, id, iv, body] = String(await inner.get("k")).split(".") as [string, string, string, string]
    expect(id).toBe(Buffer.from(hkdfSync("sha256", SECRET, SALT, "key id", 4)).toString("hex"))
    const bytes = Buffer.from(body, "base64url")
    const decipher = createDecipheriv(
      "aes-256-gcm",
      Buffer.from(hkdfSync("sha256", SECRET, SALT, "aes-256-gcm", 32)),
      Buffer.from(iv, "base64url"),
    )
    decipher.setAAD(Buffer.from("k"))
    decipher.setAuthTag(bytes.subarray(bytes.length - 16))
    const plaintext = Buffer.concat([decipher.update(bytes.subarray(0, bytes.length - 16)), decipher.final()])
    expect(JSON.parse(plaintext.toString("utf8"))).toEqual({ b: 2 })
  })

  it("binds a value to its record, so one copied to another record doesn't open", async () => {
    const { inner, store, errors } = setup()
    await inner.save("other", PINNED)
    expect(await store.get("other")).toBeUndefined()
    expect(errors[0]).toContain("could not decrypt other:")
  })

  it("uses a fresh IV for every value", async () => {
    const { inner, store } = setup()
    await store.save("a", 1)
    await store.save("b", 1)
    expect(await inner.get("a")).not.toBe(await inner.get("b"))
  })

  it("names a value sealed with another key, and reads it as missing", async () => {
    const { inner, store, errors } = setup("m".repeat(32))
    await inner.save("k", PINNED)
    expect(await store.get("k")).toBeUndefined()
    expect(errors[0]).toContain("could not decrypt k: it was sealed with another key (key id 82ab39e6;")
  })

  it("names a value in FastMCP's format, which only somamcp/node reads", async () => {
    const { inner, store, errors } = setup()
    await inner.save("k", "00ff:00ff:00ff")
    expect(await store.get("k")).toBeUndefined()
    expect(errors[0]).toContain("FastMCP's format, which only somamcp/node reads")
  })

  it("reads a tampered or malformed value as missing, without throwing", async () => {
    const { inner, store, errors } = setup()
    const [format, id, iv, body] = PINNED.split(".") as [string, string, string, string]
    const flipped = `${body.slice(0, -1)}${body.endsWith("A") ? "B" : "A"}`
    const malformed = [
      `${format}.${id}.${iv}.${flipped}`,
      `s1.${id}.!!!.AAAA`,
      `s1.${id}.${iv}.***`,
      "s1.x",
      "s2.a.b.c",
      42,
    ]
    for (const value of malformed)
      await inner.save("k", value).then(async () => expect(await store.get("k")).toBeUndefined())
    expect(errors).toHaveLength(malformed.length)
  })

  it("takes a value once", async () => {
    const { store } = setup()
    await store.save("k", "v")
    expect(await store.take?.("k")).toBe("v")
    expect(await store.get("k")).toBeUndefined()
  })
})
