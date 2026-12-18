// The clock page: an MCP App the client draws inside the conversation when `show_clock` runs.
// It loads the extension's `App` client from a pinned CDN build, so it needs no bundler; the
// page's `csp.resourceDomains` lists that origin, because the client blocks every other one.
// It writes tool results with `textContent`, never `innerHTML`: a result is data, not markup.

export const EXT_APPS_CDN = "https://unpkg.com"
export const EXT_APPS_VERSION = "2.2.0"

export const CLOCK_HTML = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Clock</title>
  <style>
    body { font-family: system-ui, sans-serif; margin: 0; padding: 1rem; }
    .time { font-size: 2rem; font-variant-numeric: tabular-nums; }
    .zone { opacity: 0.7; margin: 0.25rem 0 0.75rem; }
  </style>
</head>
<body>
  <div class="time" id="time">…</div>
  <div class="zone" id="zone"></div>
  <button id="refresh" type="button">Refresh</button>
  <script type="module">
    import { App } from "${EXT_APPS_CDN}/@modelcontextprotocol/ext-apps@${EXT_APPS_VERSION}/app-with-deps"

    const app = new App({ name: "time-server clock", version: "0.0.0" })
    let timezone = "UTC"

    const show = (result) => {
      const text = result?.content?.find((item) => item.type === "text")?.text
      if (!text) return
      try {
        const time = JSON.parse(text)
        timezone = time.timezone
        document.getElementById("time").textContent = time.local
        document.getElementById("zone").textContent = time.timezone
      } catch {
        document.getElementById("time").textContent = text
      }
    }

    // Added before connect(), so the first result isn't missed.
    app.addEventListener("toolresult", show)
    document.getElementById("refresh").addEventListener("click", async () => {
      try {
        show(await app.callServerTool({ arguments: { timezone }, name: "refresh_clock" }))
      } catch (error) {
        document.getElementById("zone").textContent = "Couldn't refresh: " + String(error?.message ?? error)
      }
    })
    await app.connect()
  </script>
</body>
</html>
`
