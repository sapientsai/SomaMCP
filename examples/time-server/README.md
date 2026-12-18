# time-server

Sample MCP time server used as a testbed for `somamcp`. Private workspace package — not published.

## Tools

- `get_current_time` — current time, optionally in an IANA timezone (default UTC)
- `convert_timezone` — convert an ISO-8601 timestamp into a target IANA timezone
- `show_clock` — the same time as `get_current_time`, shown as a clock page in clients that support MCP Apps
- `refresh_clock` — for the clock page's refresh button; marked `visibility: ["app"]`, so the client hides it from the agent

## The clock page (MCP Apps)

`src/clock.ts` is one HTML document, registered with `createUiResource` as `ui://time-server/clock`. It loads the extension's `App` client from a pinned unpkg build, which its `csp.resourceDomains` allows, and writes results with `textContent`. A larger page would be built with Vite and `vite-plugin-singlefile` instead; see the [MCP Apps quickstart](https://apps.extensions.modelcontextprotocol.io/api/documents/Quickstart.html).

To try it without a chat client, run the ext-apps repo's `basic-host` example against `http://localhost:3333/mcp`.

## Running

From this directory:

```bash
pnpm dev            # HTTP mode: http://localhost:3333/mcp (dashboard at /dashboard)
pnpm dev:stdio      # stdio transport

pnpm build && pnpm start
```

Override the port: `PORT=4000 pnpm dev`.

## Using as a gateway target

Start this server, then point another `somamcp` server at it:

```ts
import { createServer } from "somamcp"
import { createGatewayManager } from "somamcp/gateway"

createServer({
  name: "aggregator",
  version: "1.0.0",
  gatewayManager: createGatewayManager,
  gateways: [{ id: "time", url: "http://localhost:3333/mcp" }],
})
```

`somamcp/node`'s `createServer` doesn't need `gatewayManager`.

The aggregator will auto-proxy `time_get_current_time` and `time_convert_timezone`.
