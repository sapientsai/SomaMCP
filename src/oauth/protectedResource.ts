// What an MCP server tells a client that isn't signed in, or lacks a scope: the 401 and 403 that point
// at its protected resource metadata (RFC 9728), and the metadata, which names the sign-in server. The
// sign-in server is this server itself (http.ts) or a separate one (resourceServer.ts).
import { Option, Try } from "functype"
import type { Context } from "hono"

import { insufficientScope } from "../auth/challenge.js"
import { getRequestHeader } from "../auth/request.js"
import type { AuthChallenge, AuthRoute, ScopeChallenge } from "../types/auth.js"
import { UserError } from "../types/core.js"
import type { Logger } from "../types/server.js"
import { resourceFor } from "./resources.js"

const JSON_TYPE = "application/json; charset=utf-8"
const PROTECTED_RESOURCE = "/.well-known/oauth-protected-resource"

export const json = (body: unknown, status: number, headers: Record<string, string> = {}): Response =>
  new Response(JSON.stringify(body), { headers: { "Content-Type": JSON_TYPE, ...headers }, status })

/** The token a request carries in `Authorization: Bearer`. */
export const bearerOf = (request: Option<Request>): Option<string> =>
  Option(getRequestHeader(request.orUndefined(), "authorization"))
    .filter((header) => /^Bearer\s+/i.test(header))
    .map((header) => header.replace(/^Bearer\s+/i, ""))
    .filter((token) => token !== "")

/** Whether `error` is a `UserError`, whose message is written for the client. */
export const isUserError = (error: unknown): error is Error =>
  // By name too, in case two copies of somamcp are installed and instanceof fails across them.
  error instanceof UserError || (error instanceof Error && error.name === "UserError")

/** RFC 9728 §3.1: the metadata for `https://host/mcp` is at `https://host/.well-known/oauth-protected-resource/mcp`. */
const protectedResourceMetadataUrl = (resource: string): string =>
  Try(() => new URL(resource))
    .toOption()
    .fold(
      () => `${resource}${PROTECTED_RESOURCE}`,
      (url) => {
        url.pathname = `${PROTECTED_RESOURCE}${url.pathname === "/" ? "" : url.pathname}`
        return url.toString()
      },
    )

/** What a 401 tells the client about a failure: a `UserError`'s message, else nothing internal. */
const challengeMessage = (error: unknown, logger: Pick<Logger, "error">): string => {
  if (error === undefined) return "Unauthorized: Authentication failed"
  if (isUserError(error)) return error.message
  logger.error("[somamcp/oauth] authenticating an MCP request failed:", error)
  return "Unauthorized: Authentication error"
}

/**
 * The 401 for an MCP request without a valid token, in the shape mcp-proxy sent in front of
 * FastMCP: the challenge points at the protected resource metadata (RFC 9728 §5.1), and the
 * body is a JSON-RPC error that echoes the request's id. Only a `UserError` reaches the client
 * in words; anything else thrown is logged, because its message can name files or store keys.
 */
export const mcpChallenge =
  (issuer: string, logger: Pick<Logger, "error">) =>
  ({ endpoint, error, requestId }: AuthChallenge): Response => {
    const message = challengeMessage(error, logger)
    // Printable ASCII only, which is what RFC 6750 §3 allows here; the body carries the message as it is.
    const described = message.replace(/[^\x20-\x7E]/g, "?").replace(/["\\]/g, "\\$&")
    const parameters = [
      `resource_metadata="${protectedResourceMetadataUrl(resourceFor(issuer, endpoint))}"`,
      'error="invalid_token"',
      `error_description="${described}"`,
    ]
    return json({ error: { code: -32000, message }, id: requestId, jsonrpc: "2.0" }, 401, {
      "WWW-Authenticate": `Bearer ${parameters.join(", ")}`,
    })
  }

/**
 * The 403 for a tool's `requiredScopes`, pointing at the protected resource metadata as the 401
 * does. A scope not on the server's list can never be granted: a sign-in is capped at the list.
 */
export const mcpScopeChallenge =
  (issuer: string, scopes: ReadonlyArray<string>, logger: Pick<Logger, "error">) =>
  ({ endpoint, granted, requestId, required }: ScopeChallenge): Response => {
    const unreachable = required.filter((scope) => !scopes.includes(scope))
    if (unreachable.length > 0)
      logger.error(
        `[somamcp/oauth] a tool requires ${unreachable.join(", ")}, not on the server's scopes, so no sign-in can grant it.`,
      )
    return insufficientScope({
      granted,
      requestId,
      required,
      resourceMetadata: protectedResourceMetadataUrl(resourceFor(issuer, endpoint)),
    })
  }

/**
 * The metadata document, bare and with the MCP path appended (RFC 9728 §3.1). `scopes` is left out when
 * there are none to name.
 */
export const protectedResourceRoutes =
  (server: { authorizationServer: string; baseUrl: string; scopes: Option<ReadonlyArray<string>> }) =>
  (endpoint: () => string): ReadonlyArray<AuthRoute> => {
    const handler = (c: Context): Response => {
      if (c.req.path !== PROTECTED_RESOURCE && c.req.path !== `${PROTECTED_RESOURCE}${endpoint()}`)
        return new Response(null, { status: 404 })
      return json(
        {
          authorization_servers: [server.authorizationServer],
          resource: resourceFor(server.baseUrl, endpoint()),
          ...server.scopes.fold(
            () => ({}),
            (scopes) => ({ scopes_supported: scopes }),
          ),
        },
        200,
      )
    }
    return [
      { handler, method: "GET", path: PROTECTED_RESOURCE },
      { handler, method: "GET", path: `${PROTECTED_RESOURCE}/*` },
    ]
  }
