# SomaMCP

Framework for building **MCP (Model Context Protocol)** servers with built-in telemetry, introspection, agent feedback, and a backend abstraction layer.

somamcp builds on the official [MCP TypeScript SDK 2.x](https://ts.sdk.modelcontextprotocol.io/v2) behind a `BackendAdapter` interface — giving you a stable API surface, automatic telemetry, gateway-based server composition, identity/health endpoints with sensible security defaults, and HTTP artifacts out of the box. One endpoint serves both the `2026-07-28` protocol revision and 2025-era clients.

The main entry, `somamcp`, uses web-standard APIs only, so it runs on Cloudflare Workers without `nodejs_compat`, and on Deno, Bun and Node. `somamcp/node` adds what only Node can do: listening on a port, stdio, file telemetry, and reading content from a path. Coming from 1.x? See [Migrating from 1.x](#migrating-from-1x).

## Features

- **Both protocol eras** — the `2026-07-28` revision that current Claude clients request first, and the 2025 `initialize` handshake, from one endpoint
- **Runs anywhere** — the main entry is WinterTC-only (Workers, Deno, Bun, Node); `somamcp/node` adds a port listener and stdio
- **Backend abstraction** — framework-agnostic `BackendAdapter` interface; swap the underlying MCP implementation without changing consumer code
- **Structured telemetry** — pluggable `TelemetryCollector` with console, file (NDJSON), composite, and [functype-log](https://github.com/jordanburke/functype-log) adapters
- **OpenTelemetry tracing** — `somamcp/otel` opens a span around each tool call, and a trace crosses gateways to the servers behind them
- **Error classification & enrichment** — errors are auto-classified (validation / execution / timeout / gateway / auth / not_found / internal) with actionable suggestions for LLMs
- **Per-tool capture config** — configure input/output capture levels, field redaction, and output size limits per tool
- **Gateway system** — connect to remote MCP servers and proxy their tools as local tools
- **Identity & build info** — `info` MCP tool returns name, version, build commit, runtime, and capability counts; auto-populated from `SOMAMCP_BUILD_*` env vars
- **Two-tier health** — public `/health` (minimal, for Docker/k8s probes) + protected `/health/detail` (full operational state)
- **Protected artifacts** — `protected: true` on any artifact reuses the server's `authenticate` callback; dashboard and `/info` protected by default
- **Method-aware protected routes** — `addRoute({ method, path, protected, handler })` for custom `POST`/`PUT`/etc. endpoints behind the same `authenticate` gate
- **OAuth server** — `createAzureProvider` and `createOAuthProxyProvider` make the server its own OAuth 2.1 sign-in server, on Node or Workers; see [Auth Providers](#auth-providers)
- **Auto-connect with Claude** — people in a Claude Team or Enterprise organization reach an MCP server with no sign-in screen; see [Auto-connect with Claude](#auto-connect-with-claude)
- **Agent feedback tool** — `createFeedbackTool` posts agent-reported issues to GitHub or any webhook, with automatic credential/PII redaction
- **HTTP dashboard** — auto-generated overview at `/dashboard` (protected)
- **Pages inside the chat (MCP Apps)** — `createUiResource` serves a `ui://` page that clients supporting the extension draw in the conversation; see [Pages Inside the Chat](#pages-inside-the-chat-mcp-apps)
- **Pages in a browser tab** — `createPageAccess` gives a tool a single-use link that opens a page, the dashboard included, with a cookie of its own that never reaches `/mcp`; see [Pages in a Browser Tab](#pages-in-a-browser-tab)
- **Functional style** — powered by [functype](https://github.com/jordanburke/functype) (`Ref`, `Try`, `Either`)

## Installation

```bash
pnpm add somamcp
# or
npm install somamcp
```

## Quick Start

On Node, import from `somamcp/node` and start a transport:

```typescript
import { createServer } from "somamcp/node"
import { z } from "zod"

const server = createServer({
  name: "my-server",
  version: "1.0.0",
})

server.addTool({
  name: "greet",
  description: "Greet someone by name",
  parameters: z.object({ name: z.string() }),
  execute: async ({ name }) => `Hello, ${name}!`,
})

await server.start({ transportType: "stdio" })
// or: await server.start({ transportType: "httpStream", httpStream: { port: 3000 } })
```

On Cloudflare Workers (or any runtime with `fetch`), import from `somamcp` and serve requests:

```typescript
import { createServer } from "somamcp"

const server = createServer({ name: "my-worker", version: "1.0.0" })
// ...addTool as above

export default {
  fetch: (request: Request, env: Env, ctx: ExecutionContext) => server.fetch(request, env, ctx),
}
```

## Instructions

`instructions` is what a client reads about the server when it connects. It's a string, or a function of the caller's session, so each caller can get its own:

```typescript
const server = createServer<Viewer>({
  authenticate: verifyBearer,
  instructions: async (viewer) => instructionsFor(await conventionsOf(viewer)),
  name: "notes",
  version: "1.0.0",
})
```

- **Both protocol eras.** It's sent in the `initialize` result to 2025 clients and the `server/discover` result to 2026-07-28 clients.
- **No session means `undefined`.** The function gets `undefined` when the server has no `authenticate`, or on stdio without one. On stdio, `authenticate` runs once, with no request, and the function gets what it resolved.
- **When it runs.** On stdio, each time the connection builds a server: normally once, and twice when a client probes with `server/discover` and then falls back to `initialize`. Over HTTP, per request: on 2026-07-28 clients only for `server/discover`, which names its method in a header, and on 2025 clients for every request, because their method is only in the body. Cache in the function if the lookup is costly.
- **A failure fails the request.** If the function throws, rejects or returns something other than a string, the request gets a JSON-RPC internal error (HTTP 500 over HTTP), and the cause goes to `logger`, so a client never connects with its instructions missing. On 2025 clients that includes tool calls. The client never sees the cause.
- **Declare the parameter as `T | undefined`.** The type checker accepts a function that takes `T` alone, to keep `ServerConfig<T>` assignable as before, but it can still get `undefined`.
- **An empty string means no instructions.**

## Identity & Health

SomaMCP auto-registers one MCP introspection tool and three HTTP endpoints:

| Surface  | Default path / name | Protected | Returns                                                                          |
| -------- | ------------------- | --------- | -------------------------------------------------------------------------------- |
| MCP tool | `info`              | n/a       | `{ name, version, build, runtime, capabilities: { tools, resources, prompts } }` |
| HTTP     | `/health`           | No        | `{ name, status }` — minimal, status code is the real signal (200 / 503)         |
| HTTP     | `/health/detail`    | Yes       | Full `ServerHealth` (sessions, gateway topology)                                 |
| HTTP     | `/info`             | Yes       | Same shape as the `info` MCP tool                                                |
| HTTP     | `/dashboard`        | Yes       | Rendered HTML overview                                                           |

**Why two health tiers?** The public `/health` exists for infrastructure probes (Docker `HEALTHCHECK`, k8s liveness/readiness, load balancers) — they only need a status code. Operational details (session counts, gateway URLs) are reconnaissance signals and live behind `protected: true`.

### Build info

Set these env vars at deploy time (e.g. in your Dockerfile or CI) so `info` reflects the actual build:

```bash
SOMAMCP_BUILD_COMMIT=abc123
SOMAMCP_BUILD_DATE=2026-05-22T00:00:00Z
SOMAMCP_BUILD_BRANCH=main
SOMAMCP_ENVIRONMENT=production
```

Or pass them programmatically (override wins over env):

```typescript
createServer({
  name: "my-server",
  version: "1.0.0",
  build: {
    commit: process.env.GIT_SHA,
    date: process.env.BUILD_DATE,
    environment: "production",
  },
})
```

### Disabling / customizing

```typescript
createServer({
  name: "my-server",
  version: "1.0.0",
  enableIntrospection: false, // remove the `info` MCP tool
  enableHealthEndpoint: false, // remove /health and /health/detail
  enableInfoEndpoint: false, // remove /info
  enableDashboard: false, // remove /dashboard
  healthPath: "/healthz", // custom paths
  healthDetailPath: "/health/full",
  infoPath: "/about",
  introspectionPrefix: "soma_", // → `soma_info` tool name
})
```

## Who May Call an HTTP Server

A server over HTTP answers anyone who can reach its port, unless it checks. `createHttpAccess` (from `somamcp/node`) is that check: a bearer token, required by default.

```typescript
import { createHttpAccess, createServer } from "somamcp/node"

const access = createHttpAccess({ risk: "including deleting notes" })
const server = createServer({ authenticate: access.authenticate, name: "notes", version: "1.0.0" })

const host = process.env.HOST ?? "127.0.0.1"
await server.start({ httpStream: { cors: access.cors, host, port: 3000 }, transportType: "httpStream" })
access.describe(host).forEach((line) => console.error(line))
```

The operator sets it with environment variables:

| Variable                     | Default               | What it does                                                                                 |
| ---------------------------- | --------------------- | -------------------------------------------------------------------------------------------- |
| `MCP_HTTP_TOKEN`             | A new one every start | The token clients send as `Authorization: Bearer <token>`. `describe` prints a generated one |
| `HTTP_ALLOWED_ORIGINS`       | None                  | Websites that may call the server, comma-separated                                           |
| `HTTP_ALLOWED_HOSTS`         | Any                   | Host names the server answers to, comma-separated. localhost always works                    |
| `HTTP_ALLOW_UNAUTHENTICATED` | `false`               | `true` turns the token off, so any machine that can reach the port can call every tool       |

- **Answers:** no token gets a 401, and a wrong one a 403. `/health` stays open; `/health/detail`, `/info` and `/dashboard` take the token.
- **A token that is set always counts,** even with `HTTP_ALLOW_UNAUTHENTICATED=true`.
- **Turning the token off keeps websites out, not other machines.** Requests must name localhost or a host in `HTTP_ALLOWED_HOSTS`, but any program can send that name, and so can a reverse proxy. Only the MCP endpoint opens; `/health/detail`, `/info` and `/dashboard` close to everyone. Do it only where nobody else can reach the port.
- **stdio is unaffected.** It has no request to check, so you can pass `authenticate` whatever the transport.
- **Options:** `endpoint` when the MCP path isn't `/mcp`, `tokenVariable` to read the token from another variable, `risk` for the warning when the token is off, and `env` in place of `process.env`.
- **Listen on `127.0.0.1` by default,** and set `HOST=0.0.0.0` in the Dockerfile, where a container needs it.

A server that listens beyond this machine with no `authenticate` or `auth` gets a warning at startup, through `logger` or else on stderr. For each user signing in as themselves, use an [auth provider](#auth-providers) instead.

## Protected Artifacts

Any artifact can opt into auth with `protected: true`. The route runs the server's `authenticate` callback via Hono middleware — same auth model as MCP protocol calls. Rejecting or throwing with a `Response` serves that response as-is, as on the MCP endpoint. Any other rejection or throw, or resolving to `undefined`/`null`, returns 401. If `protected: true` is set but no `authenticate` is configured, the route returns 401 unconditionally.

```typescript
import { createServer, getRequestHeader } from "somamcp/node"

createServer({
  name: "my-server",
  version: "1.0.0",
  // `authenticate` receives the web Request, for MCP calls and for protected
  // routes alike. On stdio there is no request, and it receives `undefined`.
  authenticate: async (req) => {
    const header = getRequestHeader(req, "authorization")
    const token = header?.replace(/^Bearer /, "")
    if (token !== process.env.OPS_TOKEN) throw new Error("denied")
    return { user: "ops" }
  },
  artifacts: [
    {
      type: "dynamic",
      path: "/admin/stats",
      protected: true,
      handler: (c) => c.json({ secret: "stuff" }),
    },
  ],
})
```

## Protected Routes

For write endpoints, or anything the GET-only artifact shape doesn't cover, use `addRoute`. Same `authenticate` gate, method-aware, with optional `onUnauthorized` for custom 401 responses. A `Response` that `authenticate` rejects with is still served as-is, ahead of `onUnauthorized`.

```typescript
server.addRoute({
  method: ["POST", "PUT"],
  path: "/upload",
  protected: true,
  handler: async (c) => {
    const bytes = (await c.req.arrayBuffer()).byteLength
    return c.json({ bytes, status: "accepted" })
  },
  onUnauthorized: (c) =>
    c.json({ error: "unauthorized", hint: "provide Bearer" }, 401, { "WWW-Authenticate": "Bearer" }),
})
```

**Route ordering.** Hono dispatches by registration order. `addRoute` registers immediately, alongside artifacts and introspection routes. Concrete non-overlapping paths compose safely in any order; for wildcards or overlapping prefixes, register earlier to take precedence.

See [`examples/protected-upload-server`](examples/protected-upload-server) for a runnable end-to-end wiring: httpStream + `authenticate` + `addRoute` + a tool returning a content-array (text + inline image).

## Auth Providers

An auth provider is authentication that brings its own HTTP surface, such as an OAuth server. Pass it as `auth`:

```typescript
const server = createServer({ auth: provider, name: "my-server", version: "1.0.0" })
```

A provider (`AuthProvider`) has three parts:

- **`authenticate(request)`** resolves the session that tools see as `context.session`, or `undefined` when the request has no valid credentials. Protected artifacts and routes use it too. An explicit `authenticate` option takes precedence, as in FastMCP, while the provider's routes and challenge still apply.
- **`challenge({ endpoint, error, request, requestId })`** builds the response to an MCP request that failed authentication. This is typically a 401 with a `WWW-Authenticate` header. `requestId` is the request's JSON-RPC `id`, or `null` for a `GET`, a batch, or an unreadable body. `error` is what `authenticate` threw, and it is absent when `authenticate` resolved to no session. Only the MCP endpoint uses `challenge`: protected artifacts and routes keep their own `onUnauthorized`, or 401. Without a `challenge`, the endpoint answers a plain 401.
- **`routes(endpoint)`** returns unprotected routes, such as OAuth metadata and `/oauth/*` endpoints. They are mounted once, when the server is created, so a route's path must not embed the MCP endpoint, which `start({ httpStream: { endpoint } })` can move later. To serve a path under the endpoint, such as `/.well-known/oauth-protected-resource/mcp`, mount a wildcard (`/.well-known/oauth-protected-resource/*`) and compare `c.req.path` with `endpoint()`, which reads the current path.

### Gating tools

A tool's `canAccess` decides, per session, whether a caller sees and can call it. `requireAuth` and `requireScopes`, from the main entry, cover the usual checks under the names FastMCP gave them:

```typescript
import { requireAuth, requireScopes } from "somamcp"

server.addTool({ canAccess: requireAuth, name: "me" /* … */ })
server.addTool({ canAccess: requireScopes("Mail.Send"), name: "send-mail" /* … */ })
```

`requireScopes` needs every scope it names in `session.scopes`, an array or a Set. With the OAuth providers below, those are the scopes Microsoft granted.

`canAccess` hides a tool from a session that fails it, so a user with an older grant never learns the tool exists. `requiredScopes` keeps it listed, and asks for the scope when it's called (step-up):

```typescript
server.addTool({ name: "send-mail", requiredScopes: ["Mail.Send"] /* … */ })
```

A signed-in session without them gets a `403` with `WWW-Authenticate: Bearer error="insufficient_scope", scope="…"`, instead of the tool running. `scope` holds what the session has as well as what's missing, so signing in again keeps both. The MCP SDK's client answers it by sending the user through sign-in with those scopes. Other clients may just show the error; a client that ignores it can't call the tool until its user reconnects. On stdio, a session without them gets a tool error. A server with no `authenticate` has no session, so nothing is checked.

Write each scope exactly as it appears in the OAuth server's `scopes` and in what the provider reports in `session.scopes`. The comparison is case-sensitive. A scope not on `scopes` can never be granted, because a sign-in is capped at that list, and the server logs an error when a tool requires one. A scope the provider reports in another spelling never matches, so a user is asked to sign in again every time. Check `session.scopes` once before you rely on it. A refused call doesn't reach the tool, so telemetry records no `tool.error` for it.

### OAuth server (`somamcp/node`)

`createAzureProvider` makes the server its own OAuth 2.1 authorization server in front of Microsoft Entra ID. It handles dynamic client registration (RFC 7591), PKCE (RFC 7636), a consent page and token swap. Clients get the server's own JWTs, while Microsoft's tokens stay in encrypted storage, and tools see Microsoft's access token as `context.session.accessToken`.

```typescript
import { createAzureProvider, createDiskStore, createServer } from "somamcp/node"

const auth = createAzureProvider({
  allowedRedirectUriPatterns: ["https://claude.ai/*", "http://localhost:*/*"],
  baseUrl: "https://mcp.example.com",
  clientId: process.env.AZURE_CLIENT_ID!,
  clientSecret: process.env.AZURE_CLIENT_SECRET!,
  encryptionKey: process.env.TOKEN_ENCRYPTION_KEY!,
  jwtSigningKey: process.env.JWT_SIGNING_KEY!,
  scopes: ["openid", "profile", "offline_access", "User.Read"],
  tenantId: process.env.AZURE_TENANT_ID!, // the tenant's id, a GUID
  tokenStorage: createDiskStore({ directory: "/var/lib/mcp/tokens" }),
})

const server = createServer({ auth, name: "graph", version: "1.0.0" })
server.addTool({
  execute: (_args, { session }) => callGraph(session?.accessToken),
  name: "me",
  parameters: z.object({}),
})
await server.start({ httpStream: { host: "0.0.0.0", port: 3000 }, transportType: "httpStream" })
```

**Allow every redirect host a client registers.** A client registers its redirect URIs in one request, and one URI off `allowedRedirectUriPatterns` refuses them all. Some clients list several hosts at once. Gemini, for example, registers URIs on `oauth-redirect.googleusercontent.com`, `oauth-redirect-sandbox.googleusercontent.com` and `oauth-redirect-test.googleusercontent.com`, so all three must be on the list. The server logs a warning for each refused registration, with the scheme and host of the URIs it refused, up to ten. It leaves out their paths and queries, which can hold private data, and gives only the scheme when that isn't `http` or `https`.

**Use the tenant's GUID and `openid`.** With both, Microsoft sends an id token, the session knows who signed in, and accounts from other tenants are refused. With `common` or without `openid`, any account Entra ID lets sign in to the app gets a session, and nothing says whose it is. The server warns at startup when `openid` is missing.

**Who signed in.** Tools get the user from the sign-in, never from a tool argument:

- `session.claims` holds the id token's claims, or `{}` when Microsoft sent no id token or one that can't be read.
- The Azure provider's session (`AzureSession`) adds `oid` (the user's object id), `tid` (their tenant) and `upn` (their sign-in name, from `preferred_username`).
- Microsoft sends an id token only when the scopes include `openid`. Without it, all of these are empty, and the server warns at startup.
- The id token stays in the server's store, like Microsoft's other tokens. The token response to the client has no `id_token`, so a client never holds one.
- The id token comes straight from Microsoft's token endpoint over TLS, so its signature isn't checked. OpenID Connect Core §3.1.3.7 allows that, and somamcp does no JWKS fetch. The session's identity never comes from Microsoft's access token, which Microsoft says clients must treat as opaque.

**Restricting the tenant.** When `tenantId` is a tenant's id (a GUID), a sign-in whose id token names another tenant is refused. Both `tid` and the issuer must match, and the client gets `access_denied` on its redirect URI. The server keeps `openid` whatever scope a client asks for, so Microsoft always sends an id token; a sign-in that still comes back without one is refused. Two settings skip the check:

- **Server scopes without `openid`:** Microsoft never sends an id token, so there's nothing to check. The sign-in goes ahead, and the startup warning says the tenant isn't checked.
- **A domain name, or `common`, `organizations` or `consumers`:** there's no single tenant id to compare. Give the GUID to get the check.

`acceptSignIn(claims, context)` adds a rule of your own: it gets the id token's claims and returns the reason to refuse a sign-in, or `undefined` to accept it. On the Azure provider it runs after the tenant check, so it only sees accounts from your tenant.

It may return a promise, so it can ask an account registry. `context` says what the sign-in is for: `clientId`, `resource` (the MCP server, one of `resources`, or `baseUrl` when that isn't set) and the provider's `tokens`:

```typescript
acceptSignIn: async (claims, { resource }) => {
  const account = await registry.find(String(claims.sub), { signal: AbortSignal.timeout(5_000) })
  return account?.active && account.servers.includes(resource) ? undefined : "This account can't use this server."
},
```

A check that throws or rejects lets no one in, and signs no one out. Nothing is issued, the server logs the error, and the client gets `server_error` with no detail. The refresh token still works, so the client can try again once the registry answers. Return a reason only for an account you mean to refuse: on a refresh, it ends the session. Give the call a timeout, as above: a sign-in or refresh waits for it, and a refresh whose check never finishes loses the session.

The check doesn't run on MCP calls, or when a client sends a used refresh token again within `refreshRetryWindow` (60 seconds) and gets the same answer. So an account you suspend keeps working until its access token expires, an hour by default, unless you call `revokeUser` too, which stops it at once.

The tenant check and `acceptSignIn` run again on every refresh, on the newest id token. A rule tightened later, or a `tenantId` changed to a GUID, ends the sessions it now refuses: their next refresh gets `invalid_grant`, which makes the client sign in again. Access tokens already issued work until they expire, an hour by default. A session signed in without an id token, because `openid` was added later, has nothing to check. Its refreshes ask Microsoft only for what the sign-in granted, so no id token ever comes (unless `widenScopesOnRefresh` widens it for some other new scope, which brings one, and then the check runs and can end it), and it keeps refreshing, unchecked, for as long as it's in use. If those sessions must end, change `jwtSigningKey`, which signs everyone out.

`afterSignIn(step)` adds a step between the sign-in and the client's code, such as connecting another account. It runs once the account is let in. Return a `Response` to pause the sign-in and show it to the user, or `undefined` to let them through:

```typescript
const auth = createOAuthProxyProvider({
  scopes: ["openid"], // so claims.sub says who signed in
  // The vendor sends the user back to /connect/callback, with the same state.
  afterSignIn: async ({ claims, transactionId }) =>
    (await connections.has(String(claims.sub)))
      ? undefined
      : Response.redirect(vendorSignInUrl({ state: transactionId })),
  // ...
})

server.addRoute({
  handler: async (c) => {
    // Whose sign-in this is. undefined when it expired, or this is another browser.
    const step = await auth.pausedSignIn(c.req.raw, c.req.query("state") ?? "")
    if (typeof step?.claims.sub !== "string") return c.text("Start again from your app.", 400)
    await connections.save(step.claims.sub, await redeemVendorCode(c.req.query("code")))
    return c.redirect(step.resumeUrl)
  },
  method: "GET",
  path: "/connect/callback",
  protected: false,
})
```

- **`step` says who and what for:** `claims`, `clientId`, `resource`, `tokens`, `transactionId` and `resumeUrl`.
- **Keep `openid` in `scopes`.** With it, a sign-in that comes back without an id token is refused before the step. Without it, `claims` is `{}` for everyone, so `claims.sub` would put every user on the same vendor account.
- **A page you return is served as it is,** from the sign-in server's own host. Set its security headers, such as `Content-Security-Policy` with `frame-ancestors 'none'`, yourself.
- **`resumeUrl` asks again.** `acceptSignIn` and `afterSignIn` both run there, and the code is issued only when `afterSignIn` returns `undefined`. So decide by what you have on record, and opening the URL early skips nothing. To let someone decline the step, record that too.
- **Always get the account from `pausedSignIn`,** never from the `state` alone. With `afterSignIn` set, the server ties each sign-in to the browser that started it, using a cookie. Otherwise someone could send you their half-finished sign-in, and have your vendor account connected to theirs. The route must be on `baseUrl`'s host, and the vendor must come back with a redirect, not a form post.
- **The whole sign-in, steps included, must finish within `lifetimes.transaction`,** 10 minutes by default. After that the user starts again.
- **A step that throws ends the sign-in** with `server_error`, and the server logs the error.
- **It doesn't run on a refresh.** People already signed in see the step at their next sign-in, so a tool must still handle a missing connection.

`provider.revokeUser(subject)` ends every sign-in a user holds now. Their access tokens stop working at once, so their next call gets the 401, and their next refresh gets `invalid_grant`. They can sign in again straight away; to keep them out, add `acceptSignIn` as well. `subject` is the id token claim `subjectClaim` names: `sub` by default, and `oid` on the Azure provider, which tools read as `context.session.oid`. A sign-in made without that claim, such as one without `openid`, can't be matched. Microsoft's own tokens stay valid until they expire, because this server only stops using them. somamcp ships no admin endpoint. The safest way to call it is an operator's script, built with the server's `tokenStorage` (a `createDiskStore` or your own shared store) and `encryptionKey`, because every instance reads the same store:

```ts
const provider = createAzureProvider(sameConfigAsTheServer)
await provider.revokeUser(process.argv[2])
provider.close()
```

Run it on a server host, or on a machine with a synced clock. The cutoff is that machine's time: if its clock runs behind the server's, a user who signed in or refreshed within the gap isn't revoked. If it runs ahead, the user's new sign-ins are refused until the gap passes. The call returns nothing either way, and a mistyped `subject` or the wrong `encryptionKey` does nothing without saying so, so check that the user's next call gets the 401.

If you expose it as a route, check an admin credential of your own. `protected: true` isn't enough, because it lets any signed-in user through.

`createAzureProvider` takes every option of the generic provider, such as `claims`, `lifetimes` and `acceptSignIn`, except `upstream` and `store`, which it fills in itself (`tokenStorage` is its name for the store).

For another upstream provider, `createOAuthProxyProvider` takes its endpoints under `upstream` (`authorizationEndpoint`, `tokenEndpoint`, `clientId`, `clientSecret`, `name`).

**Routes:**

- `/.well-known/oauth-authorization-server` (RFC 8414)
- `/.well-known/jwks.json`, only with `accessTokenKeys`
- `/.well-known/oauth-protected-resource`, both bare and with the MCP endpoint appended (RFC 9728)
- `POST /oauth/register`
- `GET /oauth/authorize`, which shows the consent page
- `POST /oauth/consent`
- `GET /oauth/callback`. Register `<baseUrl>/oauth/callback` as the app's redirect URI in Entra ID.
- `GET /oauth/resume`, only with `afterSignIn`
- `POST /oauth/token`

An unauthenticated MCP request gets a 401 carrying `WWW-Authenticate: Bearer resource_metadata="…", error="invalid_token", error_description="…"`. The description is `Unauthorized: Authentication failed` when there's no valid token. When `authenticate` throws, the client sees the message only of a `UserError`; anything else is logged and the 401 says `Unauthorized: Authentication error`, because an internal message can name files or store keys.

**Errors.** Inside the server, failures are a tagged union, `OAuthError` (`InvalidGrant`, `UnknownClient`, `ProviderRejected` and so on), returned as the `Left` of an `Either`. They become the standard OAuth codes (`invalid_grant`, `invalid_client`, …) only where a response leaves the server, because clients act on those codes. Until the client and its redirect URI are verified, an error is shown to the user, as JSON or as a page when the browser asks for HTML. After that, it goes back to the client on its redirect URI, so the app can tell the user what happened. That includes the user cancelling at Microsoft.

**PKCE** must use `S256`. `allowPlainPkce: true` also accepts `plain`, which OAuth 2.1 and the MCP spec drop; FastMCP allowed it by default.

**`baseUrl`** is the server's public origin, such as `https://mcp.example.com`. The OAuth routes mount at the root, so a `baseUrl` with a path, query or fragment throws when the provider is created. Serve the server at the root of its own host.

**One sign-in server for several MCP servers.** Set `resources` to the URLs of the MCP servers this one signs people in for, and each token works at one of them only (RFC 8707):

```typescript
const auth = createOAuthProxyProvider({
  baseUrl: "https://auth.example.com",
  resources: ["https://notes.example.com/mcp", "https://calendar.example.com/mcp"],
  // ...
})

// On behalf of the notes server: undefined for a token issued for the calendar.
const tokens = await auth.upstreamTokens(bearer, "https://notes.example.com/mcp")
```

- **At sign-in,** the client names the server in `resource`, as the MCP spec requires, and the token's `aud` becomes that URL. A request that names none, more than one, or one off the list gets `invalid_target`.
- **After that it can't change.** A code or refresh token that comes back with another `resource` is refused with `invalid_target` and not spent. One that names none keeps its own. A used refresh token sent again within `refreshRetryWindow` gets its answer only for its own resource, and `invalid_grant` for another.
- **This server's own endpoint** accepts only tokens for itself. Put its URL on the list too if it serves tools.
- **Spelling:** URLs match whatever the case of the scheme and host, with or without one trailing slash. The token carries the list's spelling.
- **Changing the list:** people signed in before you set it stay signed in, to this server alone. When this server's own endpoint is on the list, their next refresh that names it (Claude names it on every one) ties the sign-in to that URL, as if they had signed in for it. Taking an entry off ends its sign-ins, and unsetting the list ends every sign-in tied to a resource, theirs included.

Without `resources`, `resource` is ignored and every token is for this server.

**An MCP server that trusts a separate sign-in server** uses `createResourceServerProvider`. It sends clients to the sign-in server, and asks it about each token. It holds no signing key, so breaking into it doesn't let anyone make tokens for the others. On Workers, ask over a service binding, which no public URL reaches:

```typescript
// The sign-in server's Worker, where `auth` is the provider above.
export class Tokens extends WorkerEntrypoint {
  async check(token: string, resource: string) {
    const session = await auth.sessionFor(token, resource)
    const sub = session?.claims.sub
    if (!session || typeof sub !== "string" || (await isSuspended(sub))) return undefined
    return { scopes: session.scopes, sub }
  }
}

// The notes server's Worker, with a service binding AUTH to that entrypoint.
const server = createServer({
  auth: createResourceServerProvider({
    authorizationServer: "https://auth.example.com", // the sign-in server's baseUrl
    baseUrl: "https://notes.example.com", // with the MCP path, one of its `resources`
    verify: (token, resource) => env.AUTH.check(token, resource),
  }),
  name: "notes",
  version: "1.0.0",
})
```

- **What `verify` returns is `context.session`,** so return what the tools need, and `scopes` if any tool has `requiredScopes`. `undefined` is a 401. Any object counts as a session, so turn an answer like `{ active: false }` into `undefined`.
- **Never return `sessionFor`'s session whole.** It holds the sign-in provider's access, id and refresh tokens, and the MCP server shouldn't have them. Pick the fields, as above.
- **Pass `resource` on.** The sign-in server must refuse a token for any other server, which `sessionFor` and `upstreamTokens` do. As a second guard, a JWT whose `aud` isn't this server's URL is refused before `verify` is asked. So a sign-in server that puts something else there, such as a client id, won't work with this provider.
- **It runs on every MCP request,** so suspending an account or calling `revokeUser` takes effect on the next call. Give it a timeout.
- **When `verify` throws, the client gets a 503,** and the error is logged. A 401 would make clients throw away tokens that are still good. Throw a `UserError` to send a 401 with your own message.
- **Never put `check` on a public route.** It would tell anyone with a token what it opens.

**A gateway that checks tokens by itself.** A resource server that isn't somamcp, such as an MCP gateway, usually checks tokens against a set of public keys (a JWKS). Give the sign-in server a key of yours, and it signs access tokens with it and publishes the public half:

```typescript
const auth = createOAuthProxyProvider({
  accessTokenClaims: async (user) => {
    if (user.via !== "sign-in") return { refuse: "Sign in first." }
    const person = await directory.find(String(user.claims.sub), { signal: AbortSignal.timeout(5_000) })
    return person ? { claims: { roles: person.roles, sub: person.id } } : { refuse: "You have no account here." }
  },
  accessTokenKeys: JSON.parse(env.ACCESS_TOKEN_KEYS), // { signing, published }
  baseUrl: "https://auth.example.com",
  resources: ["https://gateway.example.com/mcp"],
  scopes: ["openid", "offline_access"],
  // ...
})
```

Make an ES256 key with this, and keep what it prints in a secret:

```bash
node -e 'crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]).then(async ({ privateKey }) => { const { crv, d, kty, x, y } = await crypto.subtle.exportKey("jwk", privateKey); console.log(JSON.stringify({ signing: { alg: "ES256", crv, d, kid: crypto.randomUUID(), kty, x, y } })) })'
```

- **The keys** are JWKs, each with its own `kid` and an `alg` of `ES256` or `RS256` (an RSA key of 2048 bits or more). `signing` is a whole private key. The server throws at creation on a key of the wrong shape. A private key whose parts don't belong together is found at the first token request: the client gets `server_error`, the log says why, and no code or refresh token is used up.
- **The JWKS** is at `/.well-known/jwks.json`, and the sign-in server's metadata names it in `jwks_uri`. A gateway that takes its keys in its own config can have them printed, without a running server, by `publicJwks`:

  ```bash
  node --input-type=module -e 'import { publicJwks } from "somamcp/oauth"; console.log(JSON.stringify(publicJwks(JSON.parse(process.env.ACCESS_TOKEN_KEYS))))'
  ```

- **The tokens** follow RFC 9068: `typ` is `at+jwt`, `scope` is one string, and `sub` is the user. Have the gateway check the signature, `iss` (your `baseUrl`), `aud` and `exp`. Set `resources`, so `aud` names the gateway; without it, every token's `aud` is the sign-in server.
- **Refresh tokens stay HS256,** so a gateway can't take one for an access token. That's why `jwtSigningKey` is still needed, and why access tokens issued before you set the keys keep working here.
- **`accessTokenClaims`** decides what the token says about its user, such as roles from your own directory. The token carries exactly what it returns, and the `claims` setting isn't used. Without a `sub` from it, the token gets the id token's `subjectClaim` (`oid` on Azure). It also works without `accessTokenKeys`.
- **It runs when a code is redeemed and on every refresh,** so a changed role takes effect then. A refusal is `invalid_grant` and ends the sign-in. If it throws, the client gets `server_error` and can try again with the same code or refresh token. Returning a name the server sets itself (`aud`, `client_id`, `exp`, `iat`, `iss`, `jti`, `nbf`, `scope`, `token_use`) counts as a failure. Give it a timeout.
- **Something must name the user.** Without `openid` in `scopes` or an `accessTokenClaims`, creating the server throws. A session from before `openid` was added has no id token, so unless the hook gives a `sub`, its next refresh ends it.
- **A gateway doesn't ask this server about a token,** so `revokeUser` and a lost role only count once the token expires. `revokeUser` takes the id token's `subjectClaim`, as before, not a `sub` your hook put in the token. These tokens last an hour at most; set `lifetimes.accessTokenMax` (in seconds) for less. If the provider gives no refresh token, people sign in again that often, so keep `offline_access` in `scopes` where the provider wants it.

**Changing the key** takes three deploys, because a gateway may fetch the JWKS only every so often, and refuse a key it hasn't seen:

1. Add the next key to `published`. Wait until every gateway has fetched the keys again: at least its refresh interval plus the five minutes the JWKS may be cached. Where the keys are pasted into a gateway's config, paste the new set now.
2. Make the next key `signing`, and move the old one to `published`. Its public half is enough.
3. Once the last token the old key signed has expired, an hour later by default, remove it.

For Claude to reach a gateway like this with no sign-in screen, see [Auto-connect with Claude](#auto-connect-with-claude).

**The consent page** shows the app's registered name, the host the user returns to, the provider and the requested scopes. Anyone can register any name, so the page asks the user to approve only if they started from the return host, which is the verified part.

The page is a confirmation for the user, not a guard against a hostile client. Whoever starts a sign-in holds its transaction id, so they can approve it themselves. What stops a stolen sign-in is the redirect-URI allow-list: the code only ever goes to a URI on it. Keep `allowedRedirectUriPatterns` to hosts you trust, such as `https://claude.ai/*` and loopback.

**Redirect-URI patterns** are `http(s)://host[:port][/path]`. The scheme and host match literally, so no pattern can admit a host an attacker runs. `*` (any run) and `?` (one character) match only in the path and query, and a pattern with no path allows any path on its origin. A `*` port and plain `http` are for loopback hosts only (`localhost`, `127.0.0.1`, `[::1]`). `createAzureProvider` throws on any other pattern, such as `https://claude.ai*` or `https://*`. A client registered under a looser pattern can't use a URI the current patterns refuse.

The page has no scripts and can't be framed, and Deny comes first in the tab order. It has a light mode and works at phone width. A long scope list, such as the 20 or more a Microsoft 365 server asks for, shows its count and first 8 scopes, and the rest are one tap away under "Show all".

**Moving from FastMCP.** `createAzureProvider` takes FastMCP's `AzureProviderConfig` unchanged, so `new AzureProvider(config)` becomes `createAzureProvider(config)`, and `new DiskStore(options)` becomes `createDiskStore(options)`. The move is one way: somamcp reads everything FastMCP 4.22.10 stored and issued, so existing sign-ins survive it. It reads:

- the store layout and file names
- AES-256-GCM with the same scrypt-derived key
- FastMCP's HS256 JWTs
- the same record shapes and key prefixes

They survive only if the new server gets the same four values FastMCP had: `baseUrl` (the tokens' issuer and audience), `jwtSigningKey`, `encryptionKey`, and a `tokenStorage` on the same directory. A missing key falls back to a random one, as it does in FastMCP, which signs everyone out on the next restart.

Registered clients now expire 90 days after their last sign-in or refresh, and a day after registering if nobody signs in with them. A client FastMCP registered gets that expiry the next time it signs in or refreshes, so the store stops growing. A client unused that long gets `invalid_client` when it next tries to sign in, and some MCP clients then need the user to add the server again.

`test/node/oauth-compat.test.ts` guards this: it reads a store, tokens and HTTP captures that FastMCP generated (`test/fixtures/fastmcp-4.22.10-oauth`). `xcheck.mjs` in that directory also runs this server and FastMCP against a shared store. Its checks that FastMCP reads what somamcp writes are informational now, since nothing goes back to FastMCP.

Defaults:

- access tokens follow Microsoft's `expires_in`
- refresh tokens last 30 days
- codes last 5 minutes and sign-ins 10
- a new client lasts a day until its first sign-in completes, then 90 days after each sign-in or refresh
- the upstream timeout is 10 seconds

Set `lifetimes` to change them.

**Open registration.** Anyone can call `/oauth/register` without signing in, as MCP clients need. Two things stop that from filling the store:

- **Unused clients lapse after a day.** A client is kept for `lifetimes.unclaimedClient` (a day) until its first sign-in completes, then for `lifetimes.client` (90 days). Claude and the MCP SDK clients register right before they sign in, so they're unaffected. A client that registers and comes back after the day gets `invalid_client` at `/oauth/authorize`, and the user has to remove the server and add it again.
- **`refuseRegistration` lets you rate-limit.** It's called before the body is read, with the request's method, URL and headers but no body. Return a `Response` to refuse, with your own status and `Retry-After`, or nothing to let it through. Behind a proxy, key it on the client IP the proxy forwards: somamcp can't tell which header to trust.

```typescript
const auth = createAzureProvider({
  // ...
  refuseRegistration: (request) =>
    limiter.allow(request.headers.get("cf-connecting-ip") ?? "unknown")
      ? undefined
      : new Response(null, { headers: { "Retry-After": "60" }, status: 429 }),
})
```

**Clients known by a document.** Instead of registering, a client can use an `https` URL as its `client_id`, where a JSON document says who it is and where it may return (a [client ID metadata document](https://www.ietf.org/archive/id/draft-ietf-oauth-client-id-metadata-document-03.html), or CIMD). Claude uses one when a server offers it, even beside registration, so it stops adding a client to your store for every new connection. Say whose documents to accept:

```typescript
const auth = createAzureProvider({
  // ...
  allowedRedirectUriPatterns: ["https://claude.ai/*", "http://localhost:*", "http://127.0.0.1:*"],
  clientIdDocuments: { allow: ["claude.ai"] },
})
```

- **`allow`** takes hosts, which match exactly and never their subdomains, and the URLs of single documents. Nothing else is fetched: `/oauth/authorize` is open to anyone, so without a list a stranger could have your server fetch any address. List only public hosts you trust to say who a client is.
- **`allowedRedirectUriPatterns` still applies.** A redirect must be in the document and on your list. Claude Code's document names `http://localhost/callback` and `http://127.0.0.1/callback` with no port and listens on any, so for these clients the port is ignored on loopback.
- **A document is kept** as long as its `Cache-Control` says, between 5 minutes and a day, and an hour when it says nothing. While its host can't be reached or answers with an error of its own, the last copy serves for another day. One that is gone, has moved or now says something unusable is refused at once, and the log says why.
- **Only public clients, unless `identityAssertions` is set.** The document must allow the method `none`, and such a client must send no credentials. Claude's does.
- **Taking a host off the list** ends its clients' sessions at their next refresh, and `allow: []` ends them all. Unsetting the option only stops new sign-ins.
- **Registration still works** beside it, for clients that need it.

Behaviour to know about:

- **Request bodies are capped at 64 KiB.** A registration, consent or token request over that gets a 413. An MCP request that fails authentication is read up to 64 KiB for its JSON-RPC id; past that, the 401 has a `null` id.
- **PKCE is required.** A request without a `code_challenge` is sent back to the client with `invalid_request`.
- **The token endpoint does not check `client_secret`.** PKCE binds a code to the client that started the flow. This matches FastMCP, so clients registered there keep working.
- **The client's `scope` can narrow the server's `scopes`, never widen them.** RFC 6749 §3.3 lets a server ignore part of what a client asks for. Scopes not on the list are dropped, `openid` and `offline_access` stay whenever the list has them, and a request with nothing on the list gets the whole list. A refresh is capped at what the sign-in was granted instead (RFC 6749 §6), and one with nothing granted on it sends no scope, so Microsoft keeps the original. The token response says what Microsoft granted. MCP clients ask for `scopes_supported`, which is the server's list, so they get what they ask for.
- **A scope added to `scopes` reaches users already signed in only with `widenScopesOnRefresh: true`.** Without it, their refreshes keep what they were granted, and they get the new scope only by signing in again. With it, a refresh whose grant lacks a scope on the list (other than `openid` and `offline_access`, which Microsoft often leaves out of what it reports) asks Microsoft for the whole list, and the grant becomes what Microsoft reports. If Microsoft refuses, as it does before anyone consents to the new scope (`AADSTS65001`), the server logs a warning and asks again for the old grant, so the refresh still works. That costs one extra token request, so the server remembers the refusal and doesn't widen that sign-in to the same list again for a day: a grant widens within a day of consent being given, or at once if the list changes again. A `server_error` or `temporarily_unavailable` refusal isn't remembered, and a refresh that fails to reach Microsoft isn't retried. A configured scope Microsoft never reports back, for example one spelled in another case, makes every refresh widen; when Microsoft grants it anyway, that costs nothing extra. Only the server widens: a refresh whose client names a scope is held to its grant as before, and a user who narrowed `scope` at sign-in gets the whole list. Off by default.
- **Each token says what it is.** Issued tokens carry `token_use` (`access` or `refresh`), and each is refused in the other's place, as RFC 8725 §3.12 requires of an issuer of several kinds of JWT. FastMCP's tokens carry none, so they're accepted in either place until the client's first refresh replaces them. That's at most 30 days when FastMCP issued a refresh token, as it does with `offline_access`.
- **A sign-in must pass the consent page.** A callback for a request that was never approved is refused. This is defence in depth: the real protection is the random transaction id and the redirect-URI allow-list, because nothing ties the consent POST to the browser that showed the page.
- **Issued JWTs carry no claims from Microsoft by default.** Tools get the user from `session`, and clients treat the token as opaque. FastMCP copied every simple claim, which put each user's name, sign-in name and IP address into bearer tokens. Set `accessTokenClaims` to choose them, or `claims` to copy some (`true`, or a policy with `allow`, `block` and `prefix`). It reads the id token, and the access token unless `fromAccessToken: false`; Microsoft says clients should treat that one as opaque. `aud`, `client_id`, `exp`, `iat`, `iss`, `jti`, `nbf`, `scope` and `token_use` are never copied.
- **Without `jwtSigningKey` or `encryptionKey`, a random key is generated per process**, so sign-ins and stored tokens do not survive a restart. The server warns at startup when `jwtSigningKey` is missing, and when `encryptionKey` is missing for a store you passed in.
- **Make each key a random string of at least 32 characters,** such as `openssl rand -base64 32`. The server warns at startup about a shorter one, because it could be guessed. Changing either key signs everyone out.
- **A value that will not decrypt is logged**, so a changed `encryptionKey` shows up in the logs instead of silently signing everyone out.

Not supported: passthrough mode (handing clients the provider's own tokens), GitHub or Google presets, and checking the provider's id token against its JWKS.

### OAuth server on Workers (`somamcp/oauth`)

`somamcp/oauth` is the same OAuth server on web standards only, for Cloudflare Workers without `nodejs_compat`, and Deno and Bun. It exports `createOAuthProxyProvider`, `createAzureProvider` and a `createMemoryStore`, and takes the same options as `somamcp/node`, with three differences:

- **`store` (`tokenStorage` for Azure), `jwtSigningKey` and `encryptionKey` are required,** and the store must implement `take`. A Worker can't generate keys or keep a store of its own outside a request, and its isolates share nothing, so per-isolate defaults would break sign-in. Each key must be a random string of at least 32 characters, such as `openssl rand -base64 32`, kept in a secret; `encryptionKey: false` stores values unencrypted. A missing store, a store without `take`, or a short key throws when the provider is created. A store typed as `somamcp/node`'s `TokenStore` won't type-check here even when it has `take`, because there `take` is optional; type it as `somamcp/oauth`'s `TokenStore`.
- **Stored values use their own format, not FastMCP's.** It is AES-256-GCM under a key derived with HKDF, which doesn't stretch a weak key, hence the 32-character minimum. Each value is bound to its record, so one copied to another record doesn't open. A Worker has no FastMCP data to read. A value in FastMCP's format, or sealed with another key, reads as missing and is logged as such.
- **Nothing runs on a timer.** The server starts no cleanup timer, and `createMemoryStore` sweeps expired entries on a write instead.

```typescript
import { env } from "cloudflare:workers"
import { createServer } from "somamcp"
import { createDurableObjectStore } from "somamcp/cloudflare"
import { createAzureProvider } from "somamcp/oauth"

// The store's Durable Object class: export it, and bind it in wrangler (below).
export { OAuthStoreObject } from "somamcp/cloudflare"

// Built at module scope: the provider makes no random value and starts no timer until a request.
const server = createServer({
  auth: createAzureProvider({
    baseUrl: "https://mcp.example.com",
    clientId: env.AZURE_CLIENT_ID,
    clientSecret: env.AZURE_CLIENT_SECRET,
    encryptionKey: env.TOKEN_ENCRYPTION_KEY,
    jwtSigningKey: env.JWT_SIGNING_KEY,
    scopes: ["openid", "profile", "offline_access", "User.Read"],
    tenantId: env.AZURE_TENANT_ID,
    tokenStorage: createDurableObjectStore({ namespace: env.OAUTH_STORE }),
  }),
  name: "graph",
  version: "1.0.0",
})

export default {
  fetch: (request: Request, env: Env, ctx: ExecutionContext) => server.fetch(request, env, ctx),
}
```

```toml
# wrangler.toml
[[durable_objects.bindings]]
name = "OAUTH_STORE"
class_name = "OAuthStoreObject"

[[migrations]]
tag = "v1"
new_sqlite_classes = ["OAuthStoreObject"]
```

**The store.** `createDurableObjectStore` (`somamcp/cloudflare`) keeps records in a SQLite-backed Durable Object, shared by every isolate of every Worker bound to it. `take` is one `DELETE ... RETURNING` inside the object, so a code or refresh token is used once. Expired records are hidden on read and deleted by the object's alarm. Options:

- **`shards`** spreads records over that many objects by a hash of the key (default 1). Each object runs one call at a time, so a busy server may want more. Pick it once and never change it: a change moves some keys where they are no longer found, which loses sign-ins and revocations, so a revoked user could get back in.
- **`name`** names the objects (default `"somamcp-oauth"`), so two servers can share one binding.
- **`namespace`** is the binding. Type it `DurableObjectNamespace<OAuthStoreObject>`, as `wrangler types` does; a bare `DurableObjectNamespace` doesn't say what the object can do.

`createMemoryStore` lives in one isolate, so on Workers it suits tests only: a sign-in that lands on another isolate is lost. On other runtimes, any `TokenStore` works whose `take` is one atomic operation: Redis `GETDEL`, Postgres `DELETE ... RETURNING`, DynamoDB `DeleteItem` returning the old item, or a Deno KV atomic check-and-delete.

**A dropped refresh.** A refresh token works once, but for 60 seconds after a refresh the server gives the same answer again when the used token comes back from the same client, or from a request that names no client. A client whose connection dropped before the answer arrived still holds only the old token, so its retry gets the new tokens instead of a lost sign-in. The cost is single use for that window: whoever holds the used token gets the live ones, unless the user was revoked since. A repeat while the first refresh is still running gets `server_error` (503), which a client may retry, so the provider is asked once and nobody is signed out. Set `refreshRetryWindow` to change the 60 seconds (floored to whole seconds), or to `0` to turn it off. Pass `ctx` to `server.fetch`, as above: the token endpoint hands its work to `ctx.waitUntil`, which Cloudflare honors for up to 30 seconds after a client disconnects, so a hang-up doesn't stop a refresh between taking the old token and keeping its answer. Without `ctx`, Cloudflare may cancel that work, and the user must sign in again. A Worker killed outright in that moment, by eviction or a CPU limit, still loses the sign-in ([#120](https://github.com/sapientsai/SomaMCP/issues/120)).

### Auto-connect with Claude

Claude can vouch for a person in a Claude Team or Enterprise organization, so they reach your MCP server without signing in ([Enterprise Managed Auth](https://claude.com/docs/connectors/building/enterprise-managed-auth)). Claude sends a signed statement of who they are, an identity assertion, and gets an access token for it. Everyone else signs in as before. It works on both `somamcp/node` and `somamcp/oauth`, and is off until you set `identityAssertions`.

The MCP server it opens must check tokens by itself against your published keys: see "A gateway that checks tokens by itself" under [OAuth server](#oauth-server-somamcpnode), which also has the command that makes `ACCESS_TOKEN_KEYS`.

```typescript
const auth = createOAuthProxyProvider({
  accessTokenClaims: async (user, context) => {
    // An assertion brings a signal that stops the lookup when its time is up. A sign-in doesn't.
    const signal = context.signal ?? AbortSignal.timeout(5_000)
    const person =
      user.via === "assertion"
        ? await directory.findByVerifiedEmail(String(user.claims.email ?? "").toLowerCase(), { signal })
        : await directory.find(String(user.claims.sub), { signal })
    return person ? { claims: { roles: person.roles, sub: person.id } } : { refuse: "You have no account here." }
  },
  accessTokenKeys: JSON.parse(env.ACCESS_TOKEN_KEYS),
  baseUrl: "https://auth.example.com",
  clientIdDocuments: { allow: ["claude.ai"] },
  identityAssertions: { trustedIssuers: [{ issuer: "https://identity.anthropic.com/issuers/<your organization's>" }] },
  resources: ["https://gateway.example.com/mcp"],
  // ...
})
```

**Turn it on in Claude.** You need a Team or Enterprise plan, and to be an Owner or Primary Owner. Both servers must be reachable from the internet, and the MCP server must already name your sign-in server in its [protected resource metadata](https://modelcontextprotocol.io/specification/draft/basic/authorization). Claude's [help page](https://support.claude.com/en/articles/15537633-auto-connect-your-organization-s-apps-to-claude) has the details.

1. Deploy the sign-in server with `identityAssertions` set, because it advertises auto-connect only once it trusts an issuer. No issuer yet? Put your own `baseUrl` there, which must be `https`: that lets no one in. If your organization has another connector with Claude-issued auto-connect, use the issuer from its setup, which is the same for all of them.
2. [Add the MCP server as a custom connector for the organization](https://claude.com/docs/connectors/custom/add-unlisted#add-the-connector-for-the-organization), by its own URL: the one in `resources`, not the sign-in server's.
3. Under **Organization settings > Connectors**, open it, click **Set up** next to **Auto-connect**, and choose **Claude-issued** under **Identity source**.
4. Copy the issuer URL it shows into `trustedIssuers`, whole, in place of any placeholder, and deploy. It isn't your organization's ID. Leave the tenant field empty unless you set `audTenant`.
5. Click **Test connection**. A failure shows the step that failed and what your server answered, the hook's reason included.
6. Choose which roles get the connector, and save.

**Tested** with the real Claude on 2.20.0, on a Cloudflare Worker with a Claude-issued identity: the connection test passed, and so did a tool call in a chat. Not tried yet: auto-connect through a gateway, a gateway that fetches your keys by URL, a change of signing keys, an identity provider such as Okta, and adding the connector before the server advertises auto-connect.

Worth knowing:

- **`accessTokenClaims` alone decides who gets in.** `acceptSignIn` and the Azure provider's tenant check need an id token, so they don't run here. A `{ refuse }` reaches Claude as `access_denied` with your reason, which the admin sees when they test the connection. The token carries only what you return, and you must return a `sub`: the same one the person's own sign-ins get.
- **How to match a person.** For an assertion Claude's issuer made, match the whole `email`, ignoring case and keeping dots and plus tags, and not `sub`. For one from an identity provider, match `user.issuer` and `sub` together. Whoever runs an issuer can put any address in `email`, so trust it only for an address or domain you have verified.
- **`trustedIssuers`** are exact strings. Claude's differ only in their path, so never shorten one. Set `audTenant` to check the assertion's `aud_tenant` when it has one, and `tenant` for an issuer that serves several tenants, whose own `tenant` claim must then match.
- **It also needs** `accessTokenKeys`, `clientIdDocuments` and `resources`, and creating the server throws without them. With several `resources`, set `defaultResource` for a request that names none.
- **The store must last, and be shared by every instance.** An assertion gets one token, and the store remembers which were used. One that got none, because your hook failed, refused it or ran late, can be sent again, so your hook may be asked twice about one assertion. With the memory store, a copied one works again after a restart, until it expires. A store of your own needs `add`, as one atomic operation. The disk store's needs hard links, which a few network file systems lack.
- **The client signs for itself** with `private_key_jwt`. Claude does, from a second document of its own. A client whose document has that method must then use it for ordinary sign-ins too, and Claude does that as well. Its refresh tokens need the proof from then on: turn `identityAssertions` off, and it has to sign in again. A registered client can't use this grant.
- **The token** lasts an hour at most, with no refresh token: Claude sends a new assertion. It is for a resource server that checks tokens by itself. It opens nothing on this server's own `/mcp`, and `revokeUser` doesn't reach it.
- **Every refresh by a client with a document reads that document,** from the store while it is fresh. While the client's host is down, the last copy serves for a day. If the host says the document is gone, the refresh is refused and the refresh token is kept.
- **The whole exchange has 8 seconds,** your hook included, because Claude waits 10. After that the client gets `server_error`, and the log names the step that was still running and how long each one took. Your hook gets a `signal` in its second argument that aborts at that moment: pass it to the requests the hook makes, because nothing else stops them.
- **Don't tie an MCP session to one access token** on the resource server: Claude can get a new token while it keeps its session. If you must, answer 404 when the tie breaks, so the client starts a new session. somamcp keeps no sessions.

## Content-Array Tool Returns

A tool's `execute` may return a plain string **or** a full content-array with multimodal parts — telemetry passes the return value through unchanged. Use the exported `imageContent` / `audioContent` helpers to build parts without reaching into the backend. Both take `{ buffer }` (any `Uint8Array`, including a Node `Buffer`) or `{ url }` everywhere; the `somamcp/node` versions also take `{ path }`. A URL's or path's extension picks the MIME type.

```typescript
import { createServer, imageContent } from "somamcp/node"

server.addTool({
  name: "hello_pixel",
  description: "Text + inline image",
  parameters: z.object({ name: z.string() }),
  execute: async ({ name }) => ({
    content: [{ type: "text", text: `hello, ${name}` }, await imageContent({ path: "./banner.png" })],
  }),
})
```

## Pages Inside the Chat (MCP Apps)

A tool can show its result as a page that the client draws inside the conversation, through the [MCP Apps](https://apps.extensions.modelcontextprotocol.io/api/) extension (`io.modelcontextprotocol/ui`). The page is a `ui://` resource; the tool names it in `_meta.ui.resourceUri`.

```typescript
import { createServer, createUiResource } from "somamcp"

const board = createUiResource({
  uri: "ui://my-server/board",
  name: "Board",
  html: BOARD_HTML, // one HTML document, or (session) => string | Promise<string>
  ui: { csp: { resourceDomains: ["https://unpkg.com"] }, prefersBorder: true },
})
server.addResource(board)

server.addTool({
  name: "show_board",
  description: "Show the board",
  _meta: { ui: { resourceUri: board.uri } },
  execute: async () => JSON.stringify(await loadBoard()), // text for clients that show no pages
})

server.addTool({
  name: "refresh_board",
  description: "For the board page's refresh button",
  _meta: { ui: { resourceUri: board.uri, visibility: ["app"] } },
  execute: async () => JSON.stringify(await loadBoard()),
})
```

- **`createUiResource`** sets the MIME type clients look for (`text/html;profile=mcp-app`, exported as `MCP_APP_MIME_TYPE`), and sends `ui` both in `resources/list` and on the `resources/read` item, because clients may read either. It throws on a URI that isn't `ui://` followed by a name, or that holds whitespace.
- **`ui`** takes `csp` (`connectDomains`, `resourceDomains`, `frameDomains`, `baseUriDomains`), `permissions`, `domain` and `prefersBorder`. The client blocks every origin the page doesn't list. Keys somamcp doesn't type yet, such as the draft spec's display modes, pass through as written.
- **Any resource or template** can carry `_meta` itself, and so can each result its `load` returns; somamcp sends them as given.
- **`tools/list`** fills `_meta.ui.resourceUri` and the older flat key `_meta["ui/resourceUri"]` each from the other when only one is set, as the extension's own `registerAppTool` does, so a client that reads either finds the page. A key counts as set when it holds a non-empty string; a flat `null` or `""` is unset, so it is filled. A tool that sets both, or puts another value that isn't a string (such as `0`, `false` or `42`) in the flat key beside a URI, goes out as written. `registerAppTool` tests truthiness instead, so the two differ only on values that aren't strings.
- **Sign-in:** the page has no credentials of its own. Its tool calls go through the client, over the user's MCP session, so `authenticate`, `canAccess` and `requiredScopes` apply to them as to any call.
- **`visibility: ["app"]`** asks the client to hide a tool from the agent and let only the page call it. The client enforces it, not the server, which can't tell the two kinds of call apart, and still lists the tool so the page can call it. A client without the extension ignores `visibility` and shows the tool to the agent like any other. Keep access rules in `canAccess` and `requiredScopes`.
- **Building the page:** an interactive page uses the extension's `App` client (`addEventListener("toolresult", …)`, `callServerTool`). Bundle it into one file with Vite and `vite-plugin-singlefile`, or load a pinned CDN build that `csp.resourceDomains` allows, as the time-server example does (`examples/time-server/src/clock.ts`). Write tool results with `textContent`, not `innerHTML`.
- **Not yet:** somamcp doesn't read the client's `capabilities.extensions`, so it lists page-linked tools to every client; have each return text as well. Gateways don't pass a remote server's pages through.

## Pages in a Browser Tab

A browser tab doesn't carry the user's MCP bearer token, so a page there needs a way of its own to know who is looking. `createPageAccess` gives it one: a tool, which is already signed in, makes a link; opening the link trades it for a cookie that reaches only the page's path.

```typescript
import { createPageAccess, createServer } from "somamcp"
import { createMemoryStore } from "somamcp/oauth"

// Who is looking, as the tool records it. Keep it to what the page needs.
type Viewer = { user: string }

const pages = createPageAccess<Viewer>({
  baseUrl: "https://mcp.example.com", // the public origin; links never use the Host header
  path: "/dashboard", // this path and everything under it
  store: createMemoryStore(), // on Workers, use createDurableObjectStore from somamcp/cloudflare
})

const server = createServer({ name: "my-server", version: "1.0.0", auth, dashboardAccess: pages })

server.addTool({
  name: "open_dashboard",
  description: "A link that opens this server's dashboard in a browser",
  execute: async (_args, context) => pages.link({ user: String(context.session?.claims.sub) }),
})

server.addRoute({
  method: "GET",
  path: "/dashboard/mine",
  protected: pages,
  handler: (c) => c.json({ viewer: pages.viewer(c).orUndefined() }),
})
```

- **`protected: pages`** works on any artifact or route whose path sits under `path`, and `dashboardAccess: pages` puts the built-in `/dashboard` behind it. somamcp throws at registration for a path outside the guard.
- **`dashboardAccess` changes who sees the dashboard.** Without it, `/dashboard` asks `authenticate`. With it, anyone the guard lets in sees the dashboard's whole list: every tool, including those `canAccess` hides from them, the resources and prompts, and the gateways with their addresses. Give links only to people who should see that, or set `enableDashboard: false` and put `protected: pages` on pages of your own. With the dashboard off, `dashboardAccess` still guards everything under its path. In 2.19.0 it did nothing then, so pages there were open unless they had a `protected` of their own.
- **The cookie never authenticates `/mcp`.** Pages are checked by the guard, not by `authenticate`, so a website can't make tool calls from a browser that opened a page. A bearer token, in turn, doesn't open a guarded page.
- **`pages.link(viewer, to)`** opens a page under `path`, such as `/dashboard/item?id=1`; without `to` it opens `path`.
- **A link works once,** and for `linkLifetime` seconds (default 300). The store's atomic `take` makes sure two opens of one link start one session.
- **Opening a link takes a click.** A GET shows a button that posts the token back; only the post uses the link up, so a chat client or link preview that fetches the URL doesn't spend it. The post must come from `baseUrl`, and its answer is a 303 to the page, so the token leaves the address bar.
- **The cookie** is `HttpOnly`, `SameSite=Lax`, scoped to `path`, `Secure` (with the `__Secure-` prefix) when `baseUrl` is https, and lasts `sessionLifetime` seconds (default 3600) without renewing itself. `pages.end(c)` signs the browser out.
- **State changes** (any method but GET, HEAD and OPTIONS) under the guard must come from `baseUrl` too, or get a 403. somamcp reads `Origin`, and `Sec-Fetch-Site` when a page with `Referrer-Policy: no-referrer` makes the browser send `Origin: null`.
- **Everything under `path` is guarded,** with or without `protected` on it. Routes run in the order they're added, so somamcp throws if one under `path` was added before the guard. It can't see that a wildcard such as `/:page` overlaps: add those after. The built-in `/dashboard` is added when the server is created, ahead of any `addRoute`, so to guard pages under `/dashboard`, set `dashboardAccess`, or turn it off with `enableDashboard: false`.
- **Page accesses on one server can't overlap,** such as `/dashboard` and `/dashboard/admin`: somamcp throws. Use one for both and check `pages.viewer(c)` in the inner page, or give them separate paths.
- **Whoever opens the link is the viewer.** Someone can send their own link to another person, who then sees the sender's page, so show on the page whose it is.
- **What the page knows** is the `viewer` the tool passed to `link`, as JSON. Never pass `context.session` whole: it may hold the provider's tokens, and the store keeps the viewer as written. The store holds only hashes of links and cookies.
- **Revoking a user** in the OAuth server (`revokeUser`) doesn't end their page sessions; they run out after `sessionLifetime`. Keep it short where that matters.
- **The store** needs an atomic `take`: `createMemoryStore` from `somamcp/oauth` keeps one process's links, and only one isolate's on Workers, where a link made in one isolate may not open in another. Use `createDurableObjectStore` from `somamcp/cloudflare` there. The OAuth server's store can be shared, and so can one store between guards or servers: a link or cookie for one page access doesn't open another.

### Behind Cloudflare Access

[Cloudflare Access](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/self-hosted-public-app/) can sign people in ahead of your server, so a page opens from a bookmark, with no link from a tool. Access adds a signed token to each request it lets through. The server must check that token too: a request that reaches it another way, such as through a `workers.dev` address, hasn't been through Access.

`protected` and `dashboardAccess` take any `PageGuard`: a `path`, and a `mount` that adds a check to the server's Hono app. This one checks Access's token with [`jose`](https://github.com/panva/jose), which you install along with `hono`:

```typescript
import type { MiddlewareHandler } from "hono"
import { createRemoteJWKSet, jwtVerify } from "jose"
import { createServer, type PageGuard } from "somamcp"

const TEAM = "https://my-team.cloudflareaccess.com" // your team's domain, with no trailing slash
const AUD = "0123abcd" // the application's Audience (AUD) tag
const keys = createRemoteJWKSet(new URL(`${TEAM}/cdn-cgi/access/certs`))

const checkAccess: MiddlewareHandler = async (c, next) => {
  // The browser sends Access's cookie from other websites' pages too, so a change must come from a page here.
  const reads = c.req.method === "GET" || c.req.method === "HEAD"
  if (!reads && c.req.header("sec-fetch-site") !== "same-origin") return c.text("Forbidden", 403)

  const token = c.req.header("cf-access-jwt-assertion") ?? ""
  const claims = await jwtVerify(token, keys, {
    algorithms: ["RS256"],
    audience: AUD,
    issuer: TEAM,
    requiredClaims: ["exp"],
  }).then(
    ({ payload }) => payload,
    () => undefined, // a bad token, or no keys to check it with
  )
  if (claims === undefined) return c.text("Forbidden", 403)

  c.set("email", claims.email)
  await next()
  c.header("Cache-Control", "no-store")
}

const access: PageGuard = {
  path: "/dashboard",
  mount: (app) => {
    app.use("/dashboard/*", checkAccess) // in Hono, this matches /dashboard as well
  },
}

const server = createServer({ name: "my-server", version: "1.0.0", auth, dashboardAccess: access })

server.addRoute({
  method: "GET",
  path: "/dashboard/mine",
  protected: access, // on every page: this guard can't notice a page added before it
  handler: (c) => c.json({ email: c.get("email") }),
})
```

- **Never check this token in `authenticate`.** Access keeps the sign-in in a cookie, and `authenticate` also guards `/mcp`. If it took the token, then wherever Access covers `/mcp`, another website could try to make tool calls from a signed-in browser.
- **Give the Access application the page's path,** such as `mcp.example.com/dashboard`, not the whole host or the whole Worker. Otherwise MCP clients meet Access's sign-in instead of your server's, on `/mcp` and the OAuth routes. `/dashboard/*` [doesn't cover `/dashboard` itself](https://developers.cloudflare.com/cloudflare-one/access-controls/policies/app-paths/). A path Access misses is refused by the server, not left open.
- **Access's policy decides who gets in,** and all of them see the whole dashboard, as above. For a narrower page, check `c.get("email")` in its handler. A service token has no email, so it's `undefined` there.
- **Set the cookie to `HttpOnly` and `SameSite=Lax`** in the application's [cookie settings](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/authorization-cookie/). Both are off by default.
- **Put `protected: access` on every page under the path.** A page without it is guarded only if the guard was added first, by `dashboardAccess` (in 2.19.0, only with the dashboard on), an artifact or an earlier route. Unlike `createPageAccess`, this guard doesn't notice a page it missed, and that page is open to anyone.
- **On Workers,** Cloudflare also offers [`ctx.access`](https://developers.cloudflare.com/workers/configuration/cloudflare-access/), which needs no token check. somamcp hasn't been tested with it. The guard above runs on Workers and Node alike.

## Telemetry

Telemetry is opt-in via the `telemetry` option. Every tool/resource/prompt call is automatically wrapped with timing, error classification, and optional input/output capture.

```typescript
// createJsonFileTelemetry writes to disk, so it comes from somamcp/node.
import { createServer, createCompositeTelemetry, createConsoleTelemetry, createJsonFileTelemetry } from "somamcp/node"

const telemetry = createCompositeTelemetry([
  createConsoleTelemetry(),
  createJsonFileTelemetry({ filePath: "./logs/events.ndjson" }),
])

const server = createServer({
  name: "my-server",
  version: "1.0.0",
  telemetry,
})
```

### Per-tool capture configuration

```typescript
server.addTool({
  name: "processPayment",
  description: "Process a payment",
  parameters: z.object({ amount: z.number(), cardToken: z.string() }),
  execute: async (args) => {
    /* ... */
  },
  captureConfig: {
    captureLevel: "full",
    redactInputFields: ["cardToken"],
    maxOutputSize: 2000,
  },
})
```

Capture levels:

- `"full"` — input + output + metadata (default)
- `"metadata"` — timing + name + ids only
- `"none"` — no telemetry, and no error enrichment: a thrown error reaches the client as its bare message, without `errorCategory` or `suggestions` (see below)

### Tracing

A client can send W3C Trace Context in a request's `_meta`. somamcp checks it and hands it to the tool as `context.trace`, puts it on the tool's telemetry events, and forwards it on gateway calls. An invalid `traceparent` is dropped, and the call goes on. None of this needs a tracing library.

To record spans, add the optional peer dependency and pass a tracer:

```bash
pnpm add @opentelemetry/api
```

```typescript
import { createServer } from "somamcp"
import { createOtelTracer } from "somamcp/otel"

const server = createServer({
  name: "my-server",
  version: "1.0.0",
  tracer: createOtelTracer(),
})
```

Set up the OpenTelemetry SDK and its exporter the usual way. `createOtelTracer` uses the global provider's tracer, or the one you pass as `{ tracer }`. With no SDK it records nothing and still passes `context.trace` along.

Each tool call gets one `SERVER` span named `tools/call <tool>`, following OpenTelemetry's [semantic conventions for MCP](https://github.com/open-telemetry/semantic-conventions-genai/blob/main/docs/gen-ai/mcp.md), whose status is still Development:

- **Parent:** the client's `_meta` trace context. The span that is current on the server, such as an HTTP span, becomes a link. With nothing in `_meta`, that current span is the parent.
- **Attributes:** `mcp.method.name`, `gen_ai.tool.name`, `gen_ai.operation.name`, `jsonrpc.request.id`, and `mcp.session.id` when there is one.
- **Errors:** a tool's failure, including invalid arguments, sets `error.type` to `tool_error` and the status to `ERROR`. A call naming a tool that doesn't exist, or one hidden from this caller, isn't an error: the span is named just `tools/call`, without the name the client sent, and `rpc.status_code` is `-32602`, with no `error.type` or error status.
- **Privacy:** spans hold no arguments, results or tool error messages.

Inside a span, `context.trace` is that span's context, so gateways nest under it. On Node with a context manager, which the OpenTelemetry Node SDK sets up, a span a tool opens nests by itself. On Workers without `nodejs_compat` there is no context manager, so pass the parent yourself:

```typescript
import { otelContextFrom } from "somamcp/otel"

server.addTool({
  name: "lookup",
  execute: async (_args, context) => {
    const span = tracer.startSpan("query", {}, otelContextFrom(context.trace))
    // ...
    span.end()
    return "done"
  },
})
```

Limits: only tool calls get spans, not resources or prompts. The recommended attributes `mcp.protocol.version` and `network.transport` aren't set. A call refused with a 401 or 403 gets none. Gateway calls don't open a `CLIENT` span, so a remote server's span sits directly under the tool's. `baggage` isn't read or forwarded, because it can hold user data that a remote server shouldn't get by default. To plug in another tracing library, implement `ToolTracer`.

### Error enrichment

Errors thrown from tools are classified and returned as structured `ContentResult` responses with `isError: true`, with suggestions where they help the calling model correct itself.

```typescript
// Thrown: new Error("Request timed out after 30s")
// Returned to the model:
{
  isError: true,
  content: [{
    type: "text",
    text: JSON.stringify({
      errorCategory: "timeout",
      message: "Request timed out after 30s",
      relatedState: { toolName: "search" },
      suggestions: ["The operation timed out. Try again or reduce the scope of the request"],
    }),
  }],
}
```

How the category is chosen:

- **A `UserError` is labelled as it says,** subclasses included. `new UserError(message, { category, suggestions })` sets both. With no `category` it's `execution`: the tool ran, and what it ran failed. That category has no generic suggestion, so the model reads the message as it is. Its words are never guessed from, because a tool that passes on a remote command's output (`bash: chezmoi: command not found`) didn't write them.
- **A schema library's error thrown inside `execute` is `validation`**, recognized by its `issues` array (zod, valibot), not by its words. Arguments that fail the tool's own `parameters` never get this far: the server refuses them before `execute` runs, with the plain `Invalid arguments for tool …` message and no category. A tool that parses a remote response with zod should wrap the failure in a `UserError` with its own category, or the caller is told to check the tool's parameter schema.
- **Anything else is guessed from its message**, which is the library's own: `timeout`, `gateway`, `auth`, `not_found` or `validation` by keyword, and `internal` otherwise.

`suggestions` replaces the category's generic ones, and `suggestions: []` sends none. All of this needs the tool's telemetry wrapper, so a tool with `captureLevel: "none"` sends only the message.

```typescript
throw new UserError(`No list named "${name}"`, { category: "not_found", suggestions: ["Call list-lists first"] })
```

In 2.3 and earlier, a `UserError` with no category was labelled `validation` and came with "Check the tool's parameter schema and provide valid input".

## Gateways

Connect to remote MCP servers and proxy their tools as local tools.

```typescript
import { createServer } from "somamcp"
import { createGatewayManager } from "somamcp/gateway"

const server = createServer({
  name: "gateway-server",
  version: "1.0.0",
  gatewayManager: createGatewayManager,
  gateways: [
    {
      id: "upstream",
      url: "https://remote-mcp.example.com",
      proxyTools: true, // register remote tools as local (prefixed: "upstream_toolname")
      reconnect: true,
    },
  ],
})
```

**Gateways live in `somamcp/gateway`.** They use the MCP SDK client, which is about 54 KiB gzipped on a Worker, so the main entry doesn't load it: a server without gateways never bundles it. On the main entry, pass `gatewayManager: createGatewayManager` from `somamcp/gateway` whenever you set `gateways`; `createServer` throws without it. `somamcp/node`'s `createServer` passes it for you, and `somamcp/node` also exports `createGateway` and `createGatewayManager`.

Gateways use the MCP SDK 2.x client. They speak the `2026-07-28` revision to servers that offer it, and fall back to the 2025 `initialize` handshake for the rest. A gateway's `info.protocolVersion` reports what was negotiated.

- **`versionNegotiation`:** `"auto"` (the default) probes first with `server/discover`. Some older servers answer that probe with a 5xx error, which fails the connection; set `"legacy"` for those to skip the probe.
- **`fetch`:** Replaces the global `fetch` for that gateway's requests. The client calls it as a plain function, so wrap a Workers service binding rather than passing its method: `fetch: (url, init) => env.UPSTREAM.fetch(url, init)`.

## Agent Feedback

Let agents file issues against your repo when they hit bugs or confusing behavior. The tool auto-redacts common credential patterns and PII, and includes a tool description that explicitly warns the LLM not to include proprietary data.

```typescript
import { createServer, createFeedbackTool, createGithubFeedback } from "somamcp"

const server = createServer({ name: "my-mcp", version: "1.0.0" })

server.addTool(
  createFeedbackTool({
    provider: createGithubFeedback({
      repo: "myorg/my-mcp",
      getToken: () => process.env.GITHUB_FEEDBACK_TOKEN,
      defaultLabels: ["agent-feedback"],
    }),
    // Auto-attached to each issue (visible in the issue body)
    enrichment: async () => ({
      server: server.getInfo(),
    }),
    extraLabels: ["from-agent"],
  }),
)
```

**What gets redacted automatically** (best-effort, not a substitute for caution):

- GitHub PATs (`ghp_*`, `github_pat_*`)
- AWS access keys (`AKIA*`)
- Stripe keys (`sk_live_*`, `pk_test_*`, etc.)
- Slack tokens (`xoxb-*`, `xoxp-*`, etc.)
- JWTs
- OpenAI/Anthropic API keys
- Bearer tokens (`Bearer <secret>`)
- Email addresses
- Private IPv4 addresses (RFC1918)
- Internal hostnames (`*.internal`, `*.local`, etc.)

The tool response includes a `redactionDetails` summary so the agent knows what was scrubbed. Add custom patterns via `redactionPatterns`.

**Providers:**

- `createGithubFeedback({ repo, getToken, defaultLabels?, baseUrl? })` — posts to GitHub Issues
- `createWebhookFeedback({ url, headers?, transform? })` — generic JSON POST to any endpoint (Linear, Jira, Sentry, custom relay)

**Token security:** the token only needs `issues: write` scope on the target repo. Use a GitHub App for fleet-scale (auditable, scoped, rotatable).

## Artifacts & Dashboard

Mount HTTP routes on the embedded Hono app. A protected health dashboard is auto-mounted at `/dashboard` unless disabled.

```typescript
const server = createServer({
  name: "my-server",
  version: "1.0.0",
  enableDashboard: true, // default; requires `authenticate` to view
  artifacts: [
    {
      type: "dynamic",
      path: "/status",
      handler: (c) => c.json({ ok: true }),
    },
  ],
})

// With createServer from "somamcp/node":
await server.start({
  transportType: "httpStream",
  httpStream: { port: 8080 },
})
```

## Entry Points

| Import               | Runs on                  | `createServer` defaults to | Adds                                                                                                           |
| -------------------- | ------------------------ | -------------------------- | -------------------------------------------------------------------------------------------------------------- |
| `somamcp`            | Workers, Deno, Bun, Node | `createSdkBackend`         | —                                                                                                              |
| `somamcp/node`       | Node (and Bun)           | `createNodeBackend`        | `start()` on a port or stdio, `createHttpAccess`, `createJsonFileTelemetry`, `{ path }` in the content helpers |
| `somamcp/backend`    | anywhere                 | —                          | `createSdkBackend` and the backend types, for writing or wrapping a backend                                    |
| `somamcp/otel`       | anywhere                 | —                          | `createOtelTracer` and `otelContextFrom`. Needs the optional peer `@opentelemetry/api`.                        |
| `somamcp/gateway`    | anywhere                 | —                          | `createGatewayManager` and `createGateway`, with the MCP client they need. See Gateways.                       |
| `somamcp/oauth`      | anywhere                 | —                          | The OAuth server on web standards. See OAuth server on Workers.                                                |
| `somamcp/cloudflare` | Cloudflare Workers       | —                          | `createDurableObjectStore` and `OAuthStoreObject`, the OAuth server's store on Workers.                        |
| `somamcp/edge`       | anywhere                 | `createSdkBackend`         | Nothing: an alias of `somamcp` kept through 2.x so 1.x imports resolve. Removed in 3.0.                        |

`somamcp/node` re-exports everything in `somamcp` and shares its modules rather than copying them, so values such as `UserError` are the same whichever entry you import them from. `pnpm validate` fails if Node-only code reaches anything `somamcp` loads, or if the core is emitted twice. It also runs the main entry inside `workerd`, Cloudflare's Workers runtime, without `nodejs_compat`, with both protocol eras, auth, content helpers, errors and resources (`test/workers/`).

On the main entry, a bare `start()` listens on nothing: it marks the server started and connects gateways. `start()` with a transport rejects with a pointer to `somamcp/node`. On `somamcp/node`, a bare `start()` serves stdio.

### On Workers

```typescript
import { createServer } from "somamcp"

const server = createServer({
  name: "my-worker",
  version: "1.0.0",
  // Workers has no process.env — pass build info from the fetch handler's `env`.
  build: { commit: "abc123", environment: "production" },
})

export default {
  fetch: (request: Request, env: Env, ctx: ExecutionContext) => server.fetch(request, env, ctx),
}
```

`server.fetch` serves both the MCP endpoint and every artifact/route you register, so `/health`, `/info`, and `/dashboard` work as they do on Node.

**Types.** The MCP SDK's own `.d.mts` files mention `Buffer`, so a Workers project without `@types/node` needs `skipLibCheck: true` (Wrangler's default). somamcp's own types do not.

**Gateways** need `await server.start()` to connect and register proxied tools. Workers forbids network I/O at module scope, so call it lazily inside your first request rather than at the top level. Without it, gateway tools are never registered.

**Registering routes late.** Hono builds its router on the first request and then rejects new routes ("matcher is already built"). Register every artifact and `addRoute` before serving traffic — on Workers that means at module scope, not inside the fetch handler.

**Runtime reporting.** `getInfo().runtime` is `"edge"` on Cloudflare Workers, Deno, and Vercel Edge, and `"node"` otherwise. Edge runtimes are detected positively — `navigator.userAgent === "Cloudflare-Workers"`, or a `Deno` / `EdgeRuntime` global — rather than by the absence of `process`, because Workers with `nodejs_compat` supplies a working `process.versions.node`. On edge, `arch` / `nodeVersion` / `platform` report `"unknown"` or the user agent, rather than describing the compatibility shim. Bun deliberately reports `"node"`: it is a Node-family server runtime with full Node APIs.

## The SDK Backend

`createSdkBackend` (and `createNodeBackend`, the same backend with Node transports) builds on `@modelcontextprotocol/server` 2.x. One endpoint serves both protocol revisions:

- **`2026-07-28`**, which current Claude clients request first.
- **2025-era clients**, which open with `initialize`.

How it behaves:

- **Stateless.** Every request gets a fresh SDK server built from somamcp's registry. There are no sessions, `connect`/`disconnect` events never fire, and a 2025 client's `GET` or `DELETE` is answered `405`. `httpStream.stateless: false` is ignored, with a warning through `logger`.
- **Capabilities follow what's registered.** Over HTTP, a server advertises `prompts` only once a prompt is registered, `resources` once a resource or resource template is, and `completions` once a prompt or template is. Without them, `prompts/list`, `resources/list` and the rest answer method not found, as the spec expects, so a client doesn't spend a request per session listing nothing. `tools` and `logging` are always advertised: the `info` tool is always there, and without `logging` the SDK drops `context.log` lines silently. Each request builds its server from the registry, so the server answers for something registered later on the next request. A client caches the capabilities it saw at connect, though, so one that connected before the first prompt or resource was registered must reconnect to list it. The same holds in reverse: once the last prompt is removed, `prompts/list` answers method not found. On stdio, one server serves the whole connection, so it advertises every capability.
- **`authenticate` receives the web `Request`**, for MCP calls and for protected artifacts and routes. Read headers with `getRequestHeader`. Rejecting or throwing with a `Response` serves that response as-is, on the MCP endpoint and on protected artifacts and routes alike, so one wrong token gets one answer everywhere. Any other rejection or synchronous throw, or a nullish result, is a `401`: the auth provider's `challenge` on the MCP endpoint, and `onUnauthorized` (routes) or a plain 401 on protected artifacts and routes. On stdio there is no request: `authenticate` is called once with `undefined`, and a failure serves without a session. `canAccess` is only ever called with a real session: with none, gated tools are hidden when `authenticate` is configured and shown otherwise.
- **Errors follow SDK 2.x and the current spec.** Calling an unknown tool, or one hidden by `canAccess`, is a JSON-RPC `InvalidParams` error. Invalid arguments and thrown errors (including `UserError`) are `isError` tool results, so the model can read the message and retry. An invalid-arguments message names each bad argument by its path, as in `Invalid arguments for tool 'get-tasks': listId: Invalid input: expected string, received undefined`.
- **Schemas must describe themselves as JSON Schema** (`~standard.jsonSchema`): zod 4, ArkType, or Valibot via `@valibot/to-json-schema`. Other schemas still validate, but clients see an empty argument list; `addTool` warns through `logger`.
- **`context.client`** holds the `name` and `version` the client reports about itself. A `2026-07-28` client sends them on every request, and a 2025 client on stdio sent them during `initialize`. A 2025 client over HTTP gets `undefined` for both: each request has a fresh server, and the client sends them only during `initialize`, an earlier request. A client can send any name, so use these for logs and metrics, never for authorization.
- **`context.log` follows the client's log level.** A `2026-07-28` client receives tool logs only when its request asks for a log level (`io.modelcontextprotocol/logLevel`); otherwise the SDK drops them. 2025 clients receive them as before. Progress (`reportProgress`) is unaffected.
- **`streamKeepalive`** (`enabled`, `intervalMs`; default 20 s) writes SSE comment frames onto an in-flight call's own stream. With it on, every tool call is answered as an SSE stream, so a long call that produces no output still gets keepalives. `httpStream.enableJsonResponse` turns them off; it applies to `2026-07-28` exchanges only.
- **`maxRequestBodySize`** (bytes; default 4 MiB, the SDK's) caps an MCP request body. A larger one is answered `413` before it is parsed. Raise it for tools that take large inline arguments, such as a base64-encoded file. It applies to `fetch()` and to a port alike.
- **`httpStream.host` defaults to `localhost`.** Pass `host: "0.0.0.0"` to listen on every interface, for example in a container. Require a token first: see [Who May Call an HTTP Server](#who-may-call-an-http-server).
- **Health reports `running` from construction**, because the backend can answer `fetch()` before `start()`. `stop()` closes the listener and in-flight streams and reports `stopped` (so `/health` answers 503), but `fetch()` still answers MCP requests.
- **Removal is real:** `removeTool`, `removeResource` and `removePrompt` apply from the next request.
- **The MCP path comes first.** The backend claims the MCP endpoint before artifacts and routes, so an `addRoute` on that path is never reached.
- **`backendOptions`** (`SdkBackendOptions`) takes `mcpPath`, the endpoint for `fetch()` use (`httpStream.endpoint` overrides it), and, on `somamcp/node`, `stdioTransport`, a transport to use in place of the process's stdin/stdout.

## Backend Abstraction

The MCP implementation is reached only through the `BackendAdapter` interface. `createServer` accepts a `backend` factory; each entry supplies its default. To wrap or replace the backend, implement `BackendFactory`:

```typescript
import { createSdkBackend, type BackendFactory } from "somamcp/backend"

const myBackend: BackendFactory = (config, backendOptions) => {
  const backend = createSdkBackend(config, backendOptions)
  // ...wrap or extend it
  return backend
}
```

## Migrating from 1.x

somamcp 2.0 drops FastMCP. If you need FastMCP, stay on somamcp `^1.5`, which has both backends.

- **Node servers import from `somamcp/node`.** `start()` with `httpStream` or `stdio` now needs it; on `somamcp` it rejects. Change `import { createServer } from "somamcp"` to `"somamcp/node"`. Everything else `somamcp` exports is re-exported there.
- **A bare `start()` on `somamcp` no longer serves stdio.** It listens on nothing and resolves, so a stdio server that keeps importing from `somamcp` exits quietly. On `somamcp/node`, a bare `start()` still serves stdio.
- **`createJsonFileTelemetry` and path-based `imageContent` / `audioContent` moved to `somamcp/node`.** `{ buffer }` and `{ url }` inputs still work from `somamcp`.
- **`somamcp/edge` is an alias of `somamcp`.** `createEdgeBackend` and `EdgeBackendOptions` are gone; the main entry runs on Workers itself. `createFastMCPBackend` is gone too.
- **`authenticate` receives the web `Request` everywhere**, including protected routes on Node, where 1.x passed `http.IncomingMessage`. Its type is now `(request: Request | undefined) => Promise<T>`. `getRequestHeader` reads both shapes, so code that uses it keeps working.
- **A nullish `authenticate` result now fails protected artifacts and routes** with a 401, as it already did on the SDK backend's MCP endpoint. 1.x let it through on routes.
- **`addResourceTemplate` is typed:** it takes one `ResourceTemplate<T>`.
- **Removed options:** `httpStream.eventStore`, `streamKeepalive.logLevel`, and FastMCP's `backendOptions` (`ping`, `health`, `roots`, `oauth`).
- **Behavior from the SDK backend**, if you were on FastMCP: stateless serving, `isError` results for invalid arguments, `running` health from construction, and the rest of [The SDK Backend](#the-sdk-backend).
- **Gateways** use the SDK 2.x client; see [Gateways](#gateways).

## API Surface

**Core**

- `createServer(options)` → `SomaServerInstance`
- Types: `SomaServerOptions`, `SomaServerInstance`, `ServerHealth`, `ServerInfo`, `ServerCapabilities`, `CapabilitiesSummary`, `ToolOptions`, `ToolOptionsList`

**Primitives** (somamcp-owned, no SDK types leak through)

- `Tool`, `Resource`, `Prompt`, `Context`, `Content`, `ContentResult`, `SessionAuth`, `UserError` (and `UserErrorOptions`)

**MCP Apps**

- `createUiResource`, `MCP_APP_MIME_TYPE`
- Types: `UiResourceConfig`, `UiResourceMeta`, `UiResourceCsp`, `ResourceMeta`, `ToolUiMeta`, `ToolVisibility`

**Pages in a browser tab**

- `createPageAccess`
- Types: `PageAccess`, `PageAccessConfig`, `PageGuard`

**HTTP access** (`somamcp/node` only)

- `createHttpAccess`
- Types: `HttpAccess`, `HttpAccessOptions`

**Build info**

- `readBuildInfoFromEnv`, `resolveBuildInfo`, `getRuntimeInfo`
- Types: `BuildInfo`, `RuntimeInfo`

**Telemetry**

- `createConsoleTelemetry`, `createCompositeTelemetry`, `createLogLayerTelemetry`, `NoopTelemetry`
- `createJsonFileTelemetry` (`somamcp/node` only)
- `classifyError`, `createEnrichedError`
- Types: `TelemetryCollector`, `TelemetryEvent`, `CaptureLevel`, `ToolCaptureConfig`, `ErrorCategory`

**Gateway**

- `createProxiedTools`
- `createGateway`, `createGatewayManager` (`somamcp/gateway` and `somamcp/node` only)
- Types: `GatewayConfig`, `GatewayInstance`, `GatewayManagerFactory`, `GatewayManagerInstance`, `GatewayStatus`

**Artifacts**

- `registerArtifacts`, `createDashboardArtifact`, `createHealthArtifact`, `createHealthDetailArtifact`, `createInfoArtifact`
- Types: `StaticArtifact`, `DynamicArtifact`, `DirectoryArtifact`, `ArtifactConfig`, `ArtifactAuthenticate`

**Auth & Routes**

- `createAuthMiddleware`, `getRequestHeader`, `requireAuth`, `requireScopes`
- `auth` on `ServerConfig`: an `AuthProvider` (`authenticate`, `challenge`, `routes`); see [Auth Providers](#auth-providers)
- Types: `Authenticate`, `OnUnauthorized`, `AuthMiddlewareConfig`, `AuthProvider`, `AuthChallenge`, `AuthRoute`, `RouteConfig`, `RouteMethod`

**Transport**

- Types: `TransportConfig`, `HttpStreamConfig` (`port`, `host`, `endpoint`, `cors`, `enableJsonResponse`, `stateless`, `sslCert` / `sslKey` / `sslCa`); listening needs `somamcp/node`
- `streamKeepalive` on `ServerConfig` — `{ enabled, intervalMs }`; see [The SDK Backend](#the-sdk-backend)
- `maxRequestBodySize` on `ServerConfig` — bytes, default 4 MiB; see [The SDK Backend](#the-sdk-backend)

**Introspection**

- `createInfoTool` (auto-registered as `info`)
- `createHealthTool`, `createCapabilitiesTool`, `createConnectionsTool` (legacy, exported for manual use)

**Feedback**

- `createFeedbackTool`, `createGithubFeedback`, `createWebhookFeedback`
- `redact`, `DEFAULT_REDACTION_PATTERNS`
- Types: `FeedbackProvider`, `FeedbackToolOptions`, `GithubFeedbackOptions`, `WebhookFeedbackOptions`, `RedactionPattern`, `RedactionResult`, `NormalizedFeedback`, `FeedbackSubmitResult`

**OAuth server** (`somamcp/node`)

- `createAzureProvider`, `createOAuthProxyProvider`, `createResourceServerProvider`, `publicJwks`
- Stores: `createDiskStore`, `createMemoryStore`, `createEncryptedStore`
- Types: `AzureProviderConfig`, `AzureSession`, `OAuthAuthProvider` (adds `sessionFor(bearer, resource?)`, `upstreamTokens(bearer, resource?)`, `pausedSignIn(request, transactionId)`, `revokeUser(subject)` and `close()`), `OAuthSession`, `OAuthProxyConfig`, `ResourceServerConfig`, `AcceptSignIn`, `SignInContext`, `AccessTokenClaims`, `AccessTokenUser`, `AccessTokenContext`, `AccessTokenAnswer`, `AccessTokenKeys`, `AccessTokenKey`, `Jwks`, `PublicJwk`, `AfterSignIn`, `SignInStep`, `UpstreamConfig`, `Lifetimes`, `ClaimsPolicy`, `OAuthError`, `TokenStore`, `DiskStoreOptions`, `UpstreamTokens`

**OAuth server** (`somamcp/oauth`)

- `createAzureProvider`, `createOAuthProxyProvider`, `createResourceServerProvider`, `createMemoryStore`, `publicJwks`
- Types: as `somamcp/node`'s, with `store` (`tokenStorage`), `jwtSigningKey` and `encryptionKey` required, `TokenStore`'s `take` required, and without `DiskStoreOptions`

**OAuth store on Workers** (`somamcp/cloudflare`)

- `createDurableObjectStore`, `OAuthStoreObject`
- Types: `DurableObjectStoreOptions`, `OAuthStoreNamespace`, `OAuthStoreStub`

**Content helpers**

- `imageContent`, `audioContent` (`{ buffer }` or `{ url }`; `somamcp/node` adds `{ path }`)
- Types: `ContentInput`, `NodeContentInput` (`somamcp/node`)

**Backend** (`somamcp` and `somamcp/backend`)

- `createSdkBackend`; `createNodeBackend` (`somamcp/node` only)
- Types: `BackendAdapter`, `BackendFactory`, `BackendSession`, `SdkBackendOptions`

## Scripts

```bash
pnpm validate       # Pre-commit: format + lint + typecheck + test + build
pnpm run ci         # validate's checks without fixing, as CI runs them (type `run`: `pnpm ci` is a clean install)
pnpm test           # Run tests
pnpm build          # Build via tsdown
pnpm dev            # Watch mode
pnpm typecheck      # Type check only
```

## License

MIT © Jordan Burke

---

**A <a href="https://sapientsai.com/"><img src="https://sapientsai.com/images/logo.svg" alt="SapientsAI logo" width="18" align="absmiddle"></a> <a href="https://sapientsai.com/">SapientsAI</a> project** · Maintained by [Jordan Burke](https://github.com/jordanburke)
