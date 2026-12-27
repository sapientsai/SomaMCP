# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Overview

somamcp is a framework for building MCP (Model Context Protocol) servers with telemetry, introspection, and a backend abstraction layer. It builds on the official MCP TypeScript SDK 2.x (`@modelcontextprotocol/server`) behind a `BackendAdapter` interface. The primary entry point is `createServer()`.

**The main entry is WinterTC-only.** Nothing reachable from `src/index.ts` may import `node:*`, a Node-only package (`@hono/node-server`, `@modelcontextprotocol/server/stdio`), or use a Node global (`Buffer`, `process`). Node-only code lives in `src/node/` and is reached only from `src/node/index.ts` (`somamcp/node`). `scripts/check-worker-bundle.mjs` (the last step of `pnpm validate`) enforces this on the built output, and also that the core is emitted once, so `somamcp/node` shares the main entry's modules. It reads somamcp's own emitted code; dependencies are external. `test/scripts/check-worker-bundle.test.ts` proves each check fails on a leak. `test/workers/workerd.test.ts` bundles `test/workers/worker.ts` with esbuild and runs it in workerd through Miniflare, without `nodejs_compat`, so a Node global on the request path fails a test, dependencies included. (`@cloudflare/vitest-pool-workers` supports vitest 4 only.)

## Commands

```bash
pnpm validate                              # Pre-commit: format + lint + typecheck + test + build
pnpm run ci                                # validate's checks without fixing, as CI runs them (type `run`: `pnpm ci` is a clean install)
pnpm test                                  # Run tests once
pnpm vitest run test/Server.test.ts        # Run single test file
pnpm build                                 # Production build via tsdown
pnpm dev                                   # Watch mode build
pnpm typecheck                             # TypeScript type checking only
```

All scripts delegate to `ts-builds` (centralized TypeScript toolchain). Lint runs Oxlint (`oxlint.config.ts`, the `ts-builds/oxlint-functype` preset) and format runs oxfmt. `tsc` is TypeScript 7.1 from `@typescript/native`, and `typescript` 6 stays for tsdown. Build config is in `tsdown.config.ts`, TS config extends `ts-builds/tsconfig`.

## Architecture

### Backend Abstraction (`src/backend/`)

**Design constraint**: the MCP SDK server is only imported in `src/backend/sdk/` (and its Node transports in `src/node/listen.ts`). All other source files import from `src/types/` (somamcp-owned types).

- **`adapter.ts`** — defines `BackendAdapter<T>` interface: the contract somamcp uses to talk to any MCP implementation (addTool, addResource, addPrompt, start, stop, getApp, on events)
- **`sdk/index.ts`** — `buildSdkBackend(transports, config, options)`: the SDK 2.x backend. A Hono app whose MCP path goes to `createMcpHandler`, which serves `2026-07-28` and 2025 clients statelessly. `createSdkBackend` is it with no transports (fetch only); `createNodeBackend` (`src/node/backend.ts`) plugs in a port and stdio. `serverFor` resolves `instructions` when it's a function of the session: only for a `server/discover` (named in the `mcp-method` header) on 2026-07-28 requests, on every 2025 request (their method is in the body), and on every server a stdio connection builds (normally once; twice after a `server/discover` probe falls back to `initialize`); a plain string stays synchronous. A failure is answered -32603 and logged, on HTTP and stdio alike (`SdkTransports.stdio` takes an `onerror`).
- **`sdk/handlers.ts`** — builds a low-level SDK `Server` per request whose handlers read somamcp's registries (tools, resources, templates, prompts, completions). Over HTTP it advertises, and registers handlers for, `prompts`, `resources` and `completions` only when something of that kind is registered (the SDK refuses a handler for an unadvertised capability). `tools` and `logging` are always on: without `logging` the SDK drops `context.log` lines silently. A client caches capabilities at connect, so one connected before the first prompt or resource was registered must reconnect to see it. A stdio server (`ServerIdentity.pinned`) advertises everything, because it outlives later registrations.
- **`sdk/mapping.ts`** — somamcp types ↔ SDK wire types (JSON Schema, results, tool context)
- **`sdk/transports.ts`** — the `SdkTransports` type that `somamcp/node` implements

### somamcp Types (`src/types/`)

somamcp owns its own MCP primitive types, structurally compatible with the MCP SDK's wire types but independently defined:

- **`core.ts`** — `Tool`, `Resource`, `Prompt`, `Context`, `Content` (union of Text/Image/Audio/Resource/ResourceLink), `ContentResult`, `SessionAuth`, `SchemaParams`, `ServerStatus`, `UserError`
- **`server.ts`** — `ServerConfig`, `TransportConfig`, `Logger`

The generic auth parameter is `SessionAuth` (= `Record<string, unknown> | undefined`), threaded through Tool, Resource, Prompt, Context, and the server instance.

### Server (`src/Server.ts`)

`createServer(options)` is the main factory. It creates a `SomaServerInstance` — a wrapper around `BackendAdapter` that adds:

- **Telemetry wrapping** — every tool/resource/prompt gets wrapped with timing/error telemetry
- **Gateway management** — on `start()`, connects to configured remote MCP servers and proxies their tools
- **Introspection tool** — auto-registers `info` (`introspectionPrefix: "soma_"` → `soma_info`) unless `enableIntrospection: false`. `createHealthTool`, `createCapabilitiesTool` and `createConnectionsTool` are exported for manual use
- **Artifact serving** — registers HTTP routes on the Hono app (including an auto-generated dashboard)

`SomaServerOptions` extends `ServerConfig` with: `gateways`, `telemetry`, `artifacts`, `enableDashboard`, `enableIntrospection`, `backendOptions` (opaque pass-through to the backend; the SDK backend reads `SdkBackendOptions`).

### Server-level Types (`src/types.ts`)

Defines `SomaServerOptions`, `SomaServerInstance`, `ServerHealth`, `ServerCapabilities`, `ToolOptions`. These compose the types from `src/types/core.ts` with server-specific concerns.

### Gateway System (`src/gateway/`)

Enables server-to-server MCP communication via the SDK 2.x client (`@modelcontextprotocol/client`) and its `StreamableHTTPClientTransport`, negotiating `2026-07-28` or falling back to the 2025 handshake.

- **`Gateway.ts`** — `createGateway()` manages connection lifecycle, auto-reconnect, and remote tool discovery
- **`GatewayManager.ts`** — manages multiple gateways with `connectAll()`/`disconnectAll()` via `Promise.allSettled`
- **`toolProxy.ts`** — `createProxiedTools()` wraps remote tools as local tools with a configurable prefix

### Telemetry (`src/telemetry/`)

Pluggable via `TelemetryCollector` interface (`recordEvent` + optional `flush`). Five collectors: `NoopTelemetry` (default), `ConsoleTelemetry`, `LogLayerTelemetry`, `CompositeTelemetry`, and `JsonFileTelemetry` (`src/node/`, `somamcp/node` only).

- **`telemetryWrapper.ts`** — `wrapTool`, `wrapResource`, `wrapPrompt` decorators that record execution time, errors, and input/output with configurable capture levels and field redaction
- **`EnrichedError.ts`** — `classifyError()` categorizes errors into 6 categories with contextual suggestions
- **`traceContext.ts`** — validates the W3C `traceparent` and `tracestate` a client sends in `_meta`; `createToolContext` puts them on `context.trace`, and the gateway forwards them

The `tracer` option (`ToolTracer`, `src/types/tracing.ts`) wraps the `tools/call` handler in `src/backend/sdk/handlers.ts`, not `wrapTool`, because `info` and proxied tools skip `wrapTool`. `src/otel/index.ts` (`somamcp/otel`) implements it on `@opentelemetry/api`, an optional peer. `scripts/check-worker-bundle.mjs` fails the build if that peer reaches any other entry. `test/otel/otel.test.ts` runs it against the real SDK, and `test/workers/otel.test.ts` runs it in workerd.

Telemetry event types: `server.start`, `server.stop`, `tool.execute`, `tool.error`, `resource.load`, `resource.error`, `prompt.load`, `prompt.error`, `gateway.*`, `session.*`.

### Artifacts (`src/artifacts/`)

HTTP endpoints on the Hono app. Types: `StaticArtifact`, `DynamicArtifact`, `DirectoryArtifact`. `DashboardArtifact` auto-generates an HTML dashboard at `/dashboard`. It shows text that other servers wrote (a gateway's tool descriptions), so every value goes through `escapeHtml` (`src/utils/html.ts`, shared with the OAuth pages) and the page sends `PAGE_SECURITY_HEADERS`, which forbid scripts; `test/artifacts/DashboardArtifact.test.ts` checks every field.

### OAuth Server (`src/oauth/`; `somamcp/oauth` and `somamcp/node`)

An OAuth 2.1 authorization server in front of an upstream provider. `createAzureProvider` and `createOAuthProxyProvider` (`provider.ts`) return an `AuthProvider` (`src/types/auth.ts`) for `createServer({ auth })`. The code in `src/oauth/` is portable (Web Crypto, no `Buffer`, no timers except the time limits in `budget.ts`), and takes a `Platform` (`server.ts`) for what differs between runtimes:

- **`somamcp/node`** (`src/node/oauth/`) binds Node's: generated keys and a memory store when unset, FastMCP's encrypted format (`stores/encrypted.ts`), the `DiskStore`, and the 60-second cleanup timer a custom store relies on. Its behavior is what it was before the split.
- **`somamcp/oauth`** (`src/oauth/index.ts`) binds the portable one: `store`, `jwtSigningKey` and `encryptionKey` (or `false`) are required, keys at least 32 characters; nothing makes a random value or starts a timer at construction, because workerd refuses both at module scope (`test/workers/oauth.test.ts` runs a full sign-in there and fails if anything does). Stored values use the `s1` format (`stores/keyed.ts`: HKDF and AES-256-GCM with a key id, the record name as additional data), pinned by `test/oauth/keyed.test.ts`. Its stores: `createMemoryStore` (per isolate, for tests) and the Durable Object store in `somamcp/cloudflare`.

Signing, PKCE and the revocation key are async (Web Crypto); a dropped `await` on `verifiesChallenge` fails open, and lint (`no-misused-promises`) and the grants tests both catch it. The modules:

- `server.ts` puts the pieces together
- `authorization.ts` is the browser flow (authorize, consent, callback)
- `steps.ts` is the caller's `afterSignIn`: a `Response` pauses the sign-in (`paused:`, somamcp's own prefix, holding the request and the provider's tokens until the request would have expired), and `/oauth/resume` goes back through `finish` in `authorization.ts`, so `acceptSignIn` and `afterSignIn` run again and nothing can be skipped. With `afterSignIn` set, a cookie from `/oauth/authorize` ties the sign-in to one browser, checked at the callback, at `pausedSignIn` and at resume; checking it only from the pause on would let an attacker's unopened callback link pause in the victim's browser. Without it there is no cookie and no resume route
- `acceptance.ts` asks the caller's `acceptSignIn(claims, { clientId, resource, tokens })`, which may be async. It has three outcomes: accepted, refused (a returned reason), and failed (it threw or rejected). A failed check issues nothing but keeps the session: the client gets `server_error`, never `invalid_grant`, the refresh token goes back, and `keepRotated` saves the provider's new refresh token and nothing else from that refresh. Never turn a failure into an accept or a refusal
- `grants.ts` is the token endpoint, and runs `acceptSignIn` again on every refresh, but not when it answers a used refresh token again (accepted: `revokeUser` covers that window). With `widenScopesOnRefresh` a refresh asks for the server's whole list when the grant lacks some, and falls back to the grant if the provider refuses, remembering the refusal for a day under `widen-declined:` (somamcp's own key, outside the FastMCP contract). `revokeUser` keeps a per-user cutoff time under `revoked:` (also somamcp's own), checked on every token use, and before a code is turned into tokens, because a gateway never asks this server; `jwt.ts` marks each token `access` or `refresh` (`token_use`). A successful refresh keeps its answer for `refreshRetryWindow` seconds (60; `0` turns it off) under `refreshed:` (somamcp's own), so a client whose connection dropped can send the used refresh token again and get the same tokens, with no second call to the provider (#120 measured that workerd finishes the refresh after a hang-up, so the answer, not the work, is what gets lost). Cloudflare may still cancel the work, so `http.ts` hands the token request to `ctx.waitUntil` when `server.fetch(request, env, ctx)` passes one (`keptAlive`; Hono's `executionCtx` throws on Node, hence the `Try`). While a refresh runs, its token is noted as running under `refreshing:` (somamcp's own), from before it is taken, so a repeat gets a 503 and not `invalid_grant`. The note becomes `done` once the token is spent, and stays as it is when the token is put back: deleting it would make a token that is live again read as spent to a request that had just found it gone. When the store fails before the client has its tokens, what was used up goes back (`orUndo`): the code, and the provider's new refresh token
- `keys.ts` is the opt-in `accessTokenKeys`: ES256 or RS256 for **access tokens only**, with the public halves at `/.well-known/jwks.json` (and from `publicJwks`, built from a list of public members, never by removing private ones). Refresh tokens must stay HS256: they share `iss` and `aud`, so one signed with a published key would pass at a gateway as a bearer token. In `jwt.ts`, `kid` says which check a token gets and the key says which algorithm; a token with a `kid` must be `at+jwt` with `token_use: "access"`, and the rule that a missing `token_use` passes in either role is for HS256 (FastMCP's) alone. Web Crypto only, imported on first use. An outside verifier never asks this server, so `lifetimes.accessTokenMax` (an hour with keys) is what bounds a revoked user's access there
- `accessClaims.ts` asks the caller's `accessTokenClaims` hook what an access token says about its user, or else applies `claims`. Same three outcomes as `acceptSignIn`, and an answer it can't use is a failure. It runs before a code is taken, and on a refresh after `acceptSignIn`; the revocation check comes after both, so a slow hook can't outrun `revokeUser`. Its input is tagged (`via`), and `"assertion"` is the JWT bearer grant's. Only that one has a time limit, so only it brings `signal`, in the second argument and not on the user, which callers may copy. A hook that rejects with the signal's reason or an `AbortError` once it has aborted isn't logged as failed: the give-up already is
- `resources.ts` decides which MCP server a token is for (RFC 8707). With the `resources` setting, the client's `resource` becomes the token's `aud`, held through code and refresh; without it, `resource` is ignored and `aud` is the issuer, because clients send it regardless. The signer accepts any `aud` the server issues, so every caller must name the server it checks for: `resolve(bearer, at)` defaults to this server alone, and only the refresh path and the replay accept the whole list. The refresh token's signed `aud` is the record of the resource, so no stored grant or `refreshed:` record repeats it
- `scopes.ts` caps what a client can ask the provider for at the server's `scopes`
- `upstream.ts` talks to the provider
- `clients.ts` is registration. A new client is kept for `lifetimes.unclaimedClient` (a day) until its first sign-in completes, then for `lifetimes.client` (90 days) after each completed sign-in or refresh, so junk registrations lapse fast. `refuseRegistration` (on `OAuthProxyConfig`, run in `http.ts` before the body is read) lets a server rate-limit `/oauth/register` itself
- `clientDocuments.ts` is the opt-in `clientIdDocuments`: a client whose `client_id` is the URL of a document (CIMD draft 03). `/oauth/authorize` is open, so **nothing is fetched unless its host or URL is on `allow`**, checked on an id that must equal what the URL parser writes back. The same holds for its `jwks_uri`. `remote.ts` does the fetch: no redirects, a size limit, and a time limit that covers the body. A fetch that fails in passing (no answer, a dropped connection, a 5xx, 408 or 429) falls back on the last good copy for a day; a document that is gone, redirects or fails a check is dropped at once. Kept under `client-document:` by a hash of the URL (somamcp's own); FastMCP's CIMD records stay under `client:` and are read only while the option is unset. `clients.ts` is the one place that tells the two kinds of client apart (`find`, `documentOf`, `lists`)
- `identityAssertions.ts` is the opt-in `identityAssertions`: the JWT bearer grant for Claude's auto-connect (#159). **The `accessTokenClaims` hook is the only thing that decides who gets in there**, so creation throws without it. The order of the checks matters: the client first (`clientAuthentication.ts`, `private_key_jwt`), then the issuer by exact `iss` before any fetch, the signature and claims (`assertions.ts`, on `jose`), the resource, the hook, and the `jti` last, so a request that gets no token doesn't use the assertion up (the client is told to try again, and may send the same one). A store that can't record a `jti` refuses. `grants.ts` `authenticate` follows the client a code or refresh token was issued to, never the one a request names, and covers the `refreshed:` replay. A refresh token whose client proved itself carries `client_auth`, so it stays useless without the proof once the options are unset. Without `identityAssertions`, a refresh token with no such mark reads no document (`mayRefresh`). Keys and discovery documents go through `remoteCache.ts`, kept under `remote:`, and a failed fetch is only noted beside them, under `remote-failed:` and (when the host said the answer is gone) `remote-gone:`, so that a slow failure can't write over or delete newer keys; used `jti`s are under `used-assertion:`, through the store's atomic `add` (both somamcp's own). These tokens have no grant record, so `resolve` finds no session for them, and `resources.ts` `forAssertion` refuses this server's own endpoint. `budget.ts` caps the exchange at 8 seconds, and its `createSteps` says in the log which step was running. `within` clears its timer once the work settles: with `AbortSignal.timeout` it logged a give-up 8 seconds after every exchange (#166). It also bounds each fetch of a remote document and each request to the provider, so a custom `fetch` that ignores its signal can't hang a sign-in. What it timed may go on, so the exchange checks the signal before the hook and before the `jti`. vitest's fake timers leave `AbortSignal.timeout` real, so a test for such a timer must fake that too
- `resourceServer.ts` is `createResourceServerProvider`, for an MCP server whose sign-in server is elsewhere: the metadata names that server, and the caller's `verify(token, resource)` asks it on every request. It holds no key. A JWT's unverified `aud` is used only to refuse early. A `verify` that fails, whatever it rejects with, is a logged 503 and not a 401, so an outage doesn't cost clients their tokens; only a `UserError` or a `Response` it rejects with goes out as given. Only an object from `verify` is a session. `sessionFor` on the OAuth provider is what the sign-in server answers with. `test/workers/resource-server.test.ts` runs the two as two Workers over a service binding
- `origin.ts` holds the `baseUrl` rule both kinds of server share
- `http.ts` holds the sign-in server's routes; `protectedResource.ts` holds what any MCP server answers: the resource metadata, the MCP 401, and the 403 for a tool's `requiredScopes` (`serveMcp` in `src/backend/sdk/index.ts` reads the call ahead of the SDK, which answers a tool's failure with a 200)
- `pages.ts` is the HTML: no scripts (the CSP forbids them), so the long scope list folds with `<details>`
- `provider.ts` builds the session tools see: `claims` from the id token (never the access token, which Microsoft calls opaque), and for Azure `oid`, `tid` and `upn`, plus the tenant check when `tenantId` is a GUID
- `errors.ts` is the `OAuthError` union; `http.ts` turns it into wire codes, and `authorization.ts` does the same on redirects back to a client

**Compatibility is the contract, one way, and on Node only.** somamcp/node must keep reading what FastMCP 4.22.10 wrote, or every user of a server moved off FastMCP has to sign in again. Nothing moves back to FastMCP (Jordan, 2026-10-27), so FastMCP need not read what somamcp writes. FastMCP data lives only on Node and Docker deployments, so `somamcp/oauth` keeps none of this contract's storage format (Jordan, 2026-12-02). The contract covers:

- the key prefixes and record shapes
- the DiskStore file names and `{ expiresAt, value }` files. Only the cleanup removes an expired file, and it moves the file aside and looks again first, because a save may have put a new one under the name. One store's calls on a file take turns (`inTurn`), so none of them meets that moment; another process's still can
- the `"<iv>:<tag>:<ciphertext>"` AES-256-GCM format with the `fastmcp-oauth-proxy-salt` scrypt key
- the HS256 JWT format in `jwt.ts`, for every token unless `accessTokenKeys` is set, and for refresh tokens even then. somamcp's own tokens add `token_use`; FastMCP's lack it and are accepted in either role

`test/node/oauth-compat.test.ts` reads what FastMCP wrote (`test/fixtures/fastmcp-4.22.10-oauth`), and is the check that matters. `pnpm build && node test/fixtures/fastmcp-4.22.10-oauth/xcheck.mjs dist/node/index.js <fastmcp-4.22.10 dist>` also runs both servers on one store; its FastMCP-reads-somamcp checks are informational. Everything else, such as error wording, pages and structure, is somamcp's own.

### HTTP Access (`src/node/httpAccess.ts`; `somamcp/node`)

`createHttpAccess` is the bearer-token check for servers without per-user sign-in: one place for a rule that each server used to leave out. `authenticate` refuses with a `Response`, which the MCP endpoint and the protected pages serve as it is. With the token off, only the exact MCP path opens; the check names that path rather than the closed ones, because the router decodes paths before matching. `authenticate(undefined)` passes, because only stdio calls it without a request: never call it with no request for an HTTP call. `warnIfOpen` in `src/backend/sdk/index.ts` warns when a port beyond loopback opens with no `authenticate`, on the console when there is no `logger`. `test/node/httpAccess.test.ts` goes over a real port with `node:http`, because `fetch` won't send another `Host`.

### MCP Apps (`src/apps/`)

Pages a client draws inside the conversation (the `io.modelcontextprotocol/ui` extension). `createUiResource` builds a `ui://` resource of type `text/html;profile=mcp-app` whose `ui` settings go both on the listing and on the read item. `Resource`, `ResourceTemplate`, each `ResourceResult` and `Tool` carry `_meta`, and `handlers.ts` and `toReadResult` send it only when set, so a resource without one goes out as before. `withLegacyResourceUri` mirrors `_meta.ui.resourceUri` and the flat `ui/resourceUri` key in `tools/list`, as the extension's `registerAppTool` does: a key is set when it holds a non-empty string (the flat key's `undefined`, `null` and `""` are unset), and both set, or a non-string flat value beside a URI, go out as written. `registerAppTool` tests truthiness, so the two differ only on non-string values. `ToolUiMeta` and `UiResourceMeta` keep index signatures for draft fields, and mark each other's fields `never`, so a setting on the wrong side fails to compile. `visibility: ["app"]` tools stay listed: the client hides them, and a server can't tell a page's call from the agent's. `test/apps/ui.test.ts` reads the HTTP responses on both protocol revisions, and `test/workers/workerd.test.ts` reads a page in workerd. Not built yet: reading the client's `capabilities.extensions`, and passing pages through gateways (#144, the plan for dashboards inside the chat).

### Page Links (`src/pages/`)

Pages opened in a browser tab: step 3 of #144 (the plan for dashboards inside the chat, then in a browser tab). `createPageAccess({ baseUrl, path, store })` returns a guard that `protected` takes on an artifact or a route, and `dashboardAccess` on the built-in dashboard; `registerArtifacts` and `addRoute` call its `mount` (once per app) and throw for a path outside its own. A tool calls `link(viewer)`: a random token whose SHA-256 is saved under `page-link:` for `linkLifetime`. GET on `<path>/_open` only shows a button (no script), because clients and link previews fetch URLs; the POST, which must come from `baseUrl`, `take`s the link, saves a session under `page-session:` and answers 303 with an `HttpOnly; SameSite=Lax` cookie scoped to `path`. **The guard is the only thing that reads that cookie: never let `authenticate`, and so `/mcp`, accept it**, or any website could make tool calls from a browser that opened a page. The same-origin check reads `Origin`, and `Sec-Fetch-Site` when it is `null`, which Chrome sends from a `no-referrer` page (the button page is `same-origin` for that reason; tests that set `Origin` by hand can't see this). It applies to non-safe methods under the guard too. Store keys hash the guard's `baseUrl` and `path` with the token, so guards can share a store. `mount` throws when a route under its path came first, because Hono would run it unguarded, and when another guard on the app overlaps it, because the outer guard would refuse the inner one's links. With `enableDashboard: false`, `createServerCore` mounts `dashboardAccess` itself, before any artifact or route, so it never goes unused. The viewer is whatever the tool passes, never `context.session` (it holds provider tokens). `PageGuard` is public, so a server can write its own: the README's Cloudflare Access recipe does (step 4 of #144, the same plan), and Access's token, like the page cookie, must never reach `authenticate`. `test/pages/pageAccess.test.ts` covers the flow and a hand-written guard, and `test/workers/workerd.test.ts` runs it in workerd.

### Content Helpers (`src/content/`)

`imageContent()` and `audioContent()` — read from bytes (`{ buffer }`, any `Uint8Array`) or a URL, base64-encode without `Buffer`, and infer MIME type from extension. `src/node/content.ts` wraps them to also read `{ path }` from disk.

## Key Patterns

- **Factory functions over classes** — all modules export `create*` factories returning typed object literals
- **Closure-based state** — mutable state held via functype's `Ref<T>` (closure-based mutable cell)
- **`SessionAuth` threading** — generic type parameter `T` propagates through Server, tools, gateways, backend
- **`backendOptions` pass-through** — backend-specific config goes through `backendOptions: Record<string, unknown>`; the SDK backend reads `SdkBackendOptions` (`mcpPath`, `stdioTransport`)
- **Error handling** — `Try.fromPromise()` + `.fold()` pattern in telemetry wrappers and tool proxy; errors converted to `ContentResult` with `isError: true`

## Package Exports

- `"somamcp"` — main public API, WinterTC-only (createServer → SDK backend, types, telemetry, gateway, artifacts, introspection)
- `"somamcp/node"` — re-exports `somamcp`, plus `createServer` → `createNodeBackend` (port + stdio), `createHttpAccess`, `createJsonFileTelemetry`, and content helpers that read `{ path }`
- `"somamcp/backend"` — backend adapter types and `createSdkBackend` for advanced use
- `"somamcp/otel"` — `createOtelTracer` and `otelContextFrom`; WinterTC-safe, and the only entry that imports the optional peer `@opentelemetry/api`
- `"somamcp/gateway"` — `createGatewayManager` and `createGateway`, WinterTC-safe; with `somamcp/node`, the only entry that loads `@modelcontextprotocol/client` (`scripts/check-worker-bundle.mjs` enforces it). The main entry exports only gateway types and `createProxiedTools`, and `createServerCore` uses the client-free `noGateways` unless `gatewayManager` is passed; it throws when `gateways` is set without one. `somamcp/node` defaults `gatewayManager` to `createGatewayManager`
- `"somamcp/oauth"` — the OAuth server on web standards (`createOAuthProxyProvider`, `createAzureProvider`, `createMemoryStore`), and `createResourceServerProvider` for an MCP server that trusts one, WinterTC-safe; the bundle check covers it
- `"somamcp/cloudflare"` — `createDurableObjectStore` and `OAuthStoreObject` (`src/cloudflare/`): the OAuth store as a SQLite-backed Durable Object, `take` as one `DELETE ... RETURNING`, an alarm to sweep expired rows (set before the row is written, so a write that fails leaves none). The only entry that imports `cloudflare:workers` (`scripts/check-worker-bundle.mjs` enforces it, and `src/cloudflare/workers.d.ts` declares the part used, so the build needs no Workers types). `test/workers/durable-store.test.ts` runs two Workers on one object class: concurrent `take`, expiry and sweep, shards, and a sign-in that crosses Workers
- `"somamcp/edge"` — alias of `somamcp`, kept through 2.x; removed in 3.0

All entries build in one tsdown pass so they share chunks; see `tsdown.config.ts`.
