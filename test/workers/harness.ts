// Bundling a Worker and driving it through Miniflare, shared by the workerd tests.
import { fileURLToPath } from "node:url"

import { build } from "esbuild"
import { convertV4MiniflareOptions, Miniflare } from "miniflare"

import type { Fetchable } from "../backend/sdk-clients.js"

const SRC = fileURLToPath(new URL("../../src", import.meta.url))

/** `define` replaces names in the Worker with values made by the test, such as a key no file should hold. */
export const bundleWorker = async (entry: string, define: Record<string, string> = {}): Promise<string> => {
  const result = await build({
    alias: { "@": SRC },
    // workerd provides these itself.
    external: ["cloudflare:*"],
    bundle: true,
    // What wrangler resolves for a Worker: the SDK's _shims export picks its workerd stub.
    conditions: ["workerd", "worker", "browser"],
    define,
    entryPoints: [fileURLToPath(new URL(entry, import.meta.url))],
    format: "esm",
    logLevel: "silent",
    mainFields: ["module", "main"],
    // "neutral" knows no Node built-ins, so importing one fails the build outright.
    platform: "neutral",
    target: "es2022",
    write: false,
  })
  return result.outputFiles[0]?.text ?? ""
}

export const startWorkerd = async (script: string): Promise<Miniflare> => {
  // Miniflare 5 takes Wrangler-shaped options; the flat ones below go through its own converter.
  const mf = new Miniflare(
    convertV4MiniflareOptions({ compatibilityDate: "2026-07-01", compatibilityFlags: [], modules: true, script }),
  )
  await mf.ready
  return mf
}

/** Route a client's requests into the Worker; Miniflare's Response becomes a global one. */
export const workerFetchable = (mf: Miniflare): Fetchable => ({
  fetch: async (request) => {
    const body = request.method === "GET" || request.method === "HEAD" ? undefined : await request.arrayBuffer()
    const response = await mf.dispatchFetch(request.url, {
      body,
      headers: Object.fromEntries(request.headers),
      method: request.method,
    })
    return new Response(response.body as ReadableStream | null, {
      headers: Object.fromEntries(response.headers),
      status: response.status,
    })
  },
})
