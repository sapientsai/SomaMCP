// An MCP server whose sign-in happens on another server (RFC 9728): it sends clients there, and
// checks the tokens they come back with by asking. It issues nothing and holds no signing key, so a
// server that is broken into can't make tokens for the others.
import type { Either } from "functype"
import { Left, Option, Ref, Right } from "functype"

import type { AuthProvider } from "../types/auth.js"
import type { SessionAuth } from "../types/core.js"
import type { Logger } from "../types/server.js"
import { readClaims } from "./jwt.js"
import { checkBaseUrl } from "./origin.js"
import {
  bearerOf,
  isUserError,
  json,
  mcpChallenge,
  mcpScopeChallenge,
  protectedResourceRoutes,
} from "./protectedResource.js"
import { canonicalResource, resourceFor, sameResource } from "./resources.js"

/**
 * - `authorizationServer` — the sign-in server's issuer URL, exactly as it names itself. For a
 *   somamcp one, its `baseUrl`.
 * - `baseUrl` — this MCP server's public origin, with no path. With the MCP endpoint's path it is the
 *   server's `resource`, such as `https://notes.example.com/mcp`, which must be one of the sign-in
 *   server's `resources`.
 * - `scopes` — the scopes to name in the metadata, for clients to ask for. Unset names none.
 * - `verify` — asks the sign-in server about a token, for `resource`, this server: the session tools
 *   see as `context.session`, or `undefined` for a token that isn't valid. It must pass `resource` on,
 *   and the sign-in server must refuse a token for any other; somamcp's `sessionFor` and
 *   `upstreamTokens` do. A JWT whose `aud` doesn't name this server's URL is refused before it is asked.
 *   Any plain object is a session, so return `undefined` for an answer like `{ active: false }`. Return only
 *   the fields tools need: `sessionFor`'s whole session holds the provider's refresh token.
 *   It runs on every MCP request, so the sign-in server can end a session at once.
 *   If it throws or rejects, the request gets a 503 and the error is logged: the token may be good,
 *   and a 401 would make the client throw it away. A `UserError` it throws is a 401 with that
 *   message, and a `Response` is sent as it is. Give it a timeout, because each request waits for it.
 */
export type ResourceServerConfig<S extends SessionAuth = SessionAuth> = {
  authorizationServer: string
  baseUrl: string
  logger?: Pick<Logger, "error">
  scopes?: ReadonlyArray<string>
  // eslint-disable-next-line functype/prefer-option -- consumer-facing callback; see the note in types/core.ts on why public types stay plain
  verify: (token: string, resource: string) => S | undefined | Promise<S | undefined>
}

/** @interop Refused when the server is created: the factory has no other way to report a bad config. */
const checkAuthorizationServer = (url: string): void => {
  if (canonicalResource(url).isNone() || url.includes("?"))
    throw new Error(
      `[somamcp/oauth] authorizationServer must be the sign-in server's issuer URL, such as https://auth.example.com; got "${url}".`,
    )
}

/**
 * Whether a token may be for `resource`, as far as it says: a JWT's `aud`, read without checking its
 * signature. So it can only refuse. A token that names no audience is left to `verify`.
 */
const mayBeFor = (token: string, resource: string): boolean =>
  readClaims(token)
    .flatMap((claims) => Option(claims.aud))
    .fold(
      () => true,
      (aud) =>
        (Array.isArray(aud) ? (aud as ReadonlyArray<unknown>) : [aud]).some(
          (one) => typeof one === "string" && sameResource(one, resource),
        ),
    )

const isSession = (answer: unknown): boolean =>
  typeof answer === "object" && answer !== null && !Array.isArray(answer) && !(answer instanceof Response)

const unavailable = (): Response =>
  json(
    { error: { code: -32000, message: "The sign-in server could not be asked. Try again." }, id: null, jsonrpc: "2.0" },
    503,
    { "Cache-Control": "no-store" },
  )

/** Sign-in on a separate authorization server: `createServer({ auth })` for an MCP server that only checks tokens. */
export const createResourceServerProvider = <S extends SessionAuth = SessionAuth>(
  config: ResourceServerConfig<S>,
): AuthProvider<S> => {
  checkBaseUrl(config.baseUrl)
  checkAuthorizationServer(config.authorizationServer)
  const logger = config.logger ?? console
  const scopes = Option(config.scopes)
  // Known once createServer mounts the routes, and read on each use: `start()` can move the endpoint.
  const mounted = Ref(Option.none<() => string>())
  const routes = protectedResourceRoutes({
    authorizationServer: config.authorizationServer,
    baseUrl: config.baseUrl,
    scopes,
  })

  /**
   * What `verify` answered: a session, or none. Anything else it could resolve with from an untyped
   * binding, such as `true`, no rows as `[]`, or a `Response` nobody read, must not count as a session.
   * Left is what it threw or rejected with, as it was, even when that is `undefined`. Not
   * `Try.fromPromise`, which turns a rejected `Response` into an `Error`.
   */
  const ask = (token: string, resource: string): Promise<Either<unknown, Option<S>>> =>
    Promise.resolve()
      .then(() => config.verify(token, resource))
      .then(
        (answer: unknown) => {
          if (isSession(answer)) return Right<unknown, Option<S>>(Option(answer as S))
          return answer
            ? Left<unknown, Option<S>>(
                new Error(
                  `verify must return a session object or undefined, not ${Array.isArray(answer) ? "an array" : answer instanceof Response ? "a Response" : `a ${typeof answer}`}`,
                ),
              )
            : Right<unknown, Option<S>>(Option.none<S>())
        },
        (reason: unknown) => Left<unknown, Option<S>>(reason),
      )

  /** What to reject with when `verify` failed rather than answered. The convention is `authenticate`'s own. */
  const rejection = (error: unknown): unknown => {
    if (error instanceof Response || isUserError(error)) return error
    logger.error("[somamcp/oauth] verify failed, so a request was refused with a 503:", error)
    return unavailable()
  }

  return {
    authenticate: async (request) =>
      bearerOf(Option(request)).fold(
        () => Promise.resolve(undefined),
        async (token) => {
          const endpoint = mounted
            .get()
            .orThrow(new Error("[somamcp/oauth] pass this provider to createServer({ auth }), which mounts it."))
          const resource = resourceFor(config.baseUrl, endpoint())
          if (!mayBeFor(token, resource)) return undefined
          return (await ask(token, resource)).fold(
            (failure) => Promise.reject<S | undefined>(rejection(failure)),
            (session) => Promise.resolve(session.orUndefined()),
          )
        },
      ),
    challenge: mcpChallenge(config.baseUrl, logger),
    routes: (endpoint) => {
      mounted.set(Option(endpoint))
      return routes(endpoint)
    },
    // With no scopes named here, there is no list a tool's scope could be missing from.
    scopeChallenge: (challenge) =>
      mcpScopeChallenge(
        config.baseUrl,
        scopes.getOrElse(() => challenge.required),
        logger,
      )(challenge),
  }
}
