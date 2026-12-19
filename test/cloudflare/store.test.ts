// createDurableObjectStore's own rules, against a fake binding: shards is checked when the
// store is made, keys spread by a hash that must never change, and nothing touches the binding
// until a call.
import { describe, expect, it } from "vitest"

import { createDurableObjectStore, type OAuthStoreNamespace } from "../../src/cloudflare/store.js"

const fakeNamespace = () => {
  const names: string[] = []
  const namespace: OAuthStoreNamespace = {
    get: (id) => {
      names.push(String(id))
      return {
        add: async () => true,
        delete: async () => {},
        get: async () => undefined,
        save: async () => {},
        sweep: async () => {},
        take: async () => undefined,
      }
    },
    idFromName: (name) => name,
  }
  return { names, namespace }
}

describe("createDurableObjectStore", () => {
  it.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY])("refuses shards: %s", (shards) => {
    expect(() => createDurableObjectStore({ namespace: fakeNamespace().namespace, shards })).toThrow(
      "shards must be a whole number of at least 1",
    )
  })

  it("touches the binding only when called", async () => {
    const { names, namespace } = fakeNamespace()
    const store = createDurableObjectStore({ namespace })
    expect(names).toEqual([])
    await store.get("k")
    expect(names).toEqual(["somamcp-oauth/0"])
  })

  it("puts each key on the shard its FNV-1a hash picks, which must never change", async () => {
    const { names, namespace } = fakeNamespace()
    const store = createDurableObjectStore({ name: "s", namespace, shards: 4 })
    for (const key of ["a", "client:abc", "revoked:0123", "refresh:xyz", "b"]) await store.get(key)
    // FNV-1a 32-bit, checked with an independent BigInt version: a e40c292c, client:abc 20607844,
    // revoked:0123 a351a869, refresh:xyz 425843a5, b e70c2de5. Pinned: a change here moves keys.
    expect(names).toEqual(["s/0", "s/0", "s/1", "s/1", "s/1"])
  })
})
