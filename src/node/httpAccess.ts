// Who may call a server over HTTP, read from the environment: a bearer token by default.
import { createHash, timingSafeEqual } from "node:crypto"

import { List, Option } from "functype"

import { randomHex } from "../oauth/secrets.js"

export type HttpAccessOptions = {
  /** The MCP path, as given to `httpStream.endpoint`. Defaults to `/mcp`. */
  endpoint?: `/${string}`
  /** Where the settings are read, once, when the access is created. Defaults to `process.env`. */
  env?: NodeJS.ProcessEnv
  /** What a caller could do, for the warning when the token is off. Finishes "can use every tool, ". */
  risk?: string
  /** The variable that holds the token. Defaults to `MCP_HTTP_TOKEN`. */
  tokenVariable?: string
}

export type HttpAccess = {
  /**
   * For `createServer`. Refuses an HTTP request that doesn't qualify, on the MCP endpoint and on
   * protected artifacts and routes. stdio has no request, and always passes.
   */
  readonly authenticate: (request: Request | undefined) => Promise<Record<string, unknown>>
  /** For `httpStream.cors`: the listed origins, or `false` with none. Never every origin. */
  readonly cors: false | { readonly origin: ReadonlyArray<string> }
  /**
   * Lines to log once the server listens on `host`: how clients get in, and what to fix. They
   * hold the token when it was generated, since nobody could connect without it.
   */
  readonly describe: (host?: string) => ReadonlyArray<string>
}

type Rules = {
  readonly allowedHosts: ReadonlyArray<string>
  readonly allowedOrigins: ReadonlyArray<string>
  readonly endpoint: string
  /** None only when the operator turned the token off. */
  readonly token: Option<string>
}

/** A shorter token than this could be guessed, since nothing limits the tries. */
const SHORT_TOKEN = 16

const LOOPBACK_NAMES: ReadonlyArray<string> = ["localhost", "127.0.0.1", "[::1]"]
const LOOPBACK_HOSTS: ReadonlyArray<string> = ["localhost", "127.0.0.1", "::1"]

/** Hostname of a `Host` header or a list entry: lower case, no port, IPv6 in brackets. */
const hostnameOf = (host: string): Option<string> => {
  const url = `http://${host}`
  return !/[/@?#\\*]/.test(host) && URL.canParse(url) ? Option(new URL(url).hostname) : Option.none()
}

/** A whole origin, to compare exactly. `*`, and anything else that isn't an origin, gives none. */
const originOf = (value: string): Option<string> =>
  URL.canParse(value) ? Option(new URL(value).origin).filter((origin) => origin !== "null") : Option.none()

const sha256 = (value: string): Uint8Array => createHash("sha256").update(value).digest()

const refusal = (status: 401 | 403, error: string): Response =>
  Response.json({ error }, { headers: status === 401 ? { "WWW-Authenticate": "Bearer" } : {}, status })

const checkToken = (request: Request, token: string): Option<Response> =>
  Option(/^Bearer +(.+)$/i.exec(request.headers.get("authorization") ?? "")?.[1]).fold(
    () => Option(refusal(401, "Unauthorized: send the server's token as Authorization: Bearer <token>")),
    (given) =>
      timingSafeEqual(sha256(given), sha256(token)) ? Option.none() : Option(refusal(403, "Forbidden: wrong token")),
  )

const checkHost = (request: Request, { allowedHosts, token }: Rules): boolean =>
  // With a token, the Host check is opt-in: it would break LAN names and reverse proxies, and a
  // website that points its own name at this machine (DNS rebinding) can't send the token anyway.
  (token.isSome() && allowedHosts.length === 0) ||
  hostnameOf(request.headers.get("host") ?? "").exists(
    (name) => LOOPBACK_NAMES.includes(name) || allowedHosts.includes(name),
  )

const checkOrigin = (request: Request, { allowedOrigins, token }: Rules): boolean =>
  // Only browsers send Origin. A page on another local port is another origin, so loopback gets no pass.
  token.isSome() || !Option(request.headers.get("origin")).exists((origin) => !allowedOrigins.includes(origin))

/** The response that refuses this request, or none when it may proceed. */
const refuse = (request: Request, rules: Rules): Option<Response> => {
  if (!checkHost(request, rules)) return Option(refusal(403, "Forbidden: this host name is not allowed"))
  if (!checkOrigin(request, rules)) return Option(refusal(403, "Forbidden: this origin is not allowed"))
  return rules.token.fold(
    // Without a token only the MCP endpoint opens. It is named, rather than the closed paths, because the
    // router decodes a path before matching: /%68ealth/detail reaches /health/detail.
    () =>
      new URL(request.url).pathname === rules.endpoint
        ? Option.none<Response>()
        : Option(refusal(401, "Unauthorized: this page needs a token, and the server has none set")),
    (token) => checkToken(request, token),
  )
}

/**
 * The HTTP access rules every server needs, from the environment. HTTP requires a bearer token
 * unless the operator says otherwise:
 *
 * - `MCP_HTTP_TOKEN` (or `tokenVariable`) is the token. Unset or blank, a new one is made at every
 *   start, and `describe` prints it.
 * - `HTTP_ALLOWED_ORIGINS` lists the websites that may call the server. None by default.
 * - `HTTP_ALLOWED_HOSTS` lists the host names it answers to. With a token, unset means any.
 * - `HTTP_ALLOW_UNAUTHENTICATED=true` turns the token off. Requests must then name localhost or a
 *   listed host, which stops websites but not other machines: a caller writes its own `Host`. A
 *   token that is set still wins, so a flag left on can't open the server.
 *
 * @example
 * const access = createHttpAccess()
 * const server = createServer({ authenticate: access.authenticate, name: "notes", version: "1.0.0" })
 * await server.start({ httpStream: { cors: access.cors, host, port }, transportType: "httpStream" })
 * access.describe(host).forEach((line) => console.error(line))
 */
export const createHttpAccess = (options: HttpAccessOptions = {}): HttpAccess => {
  const env = options.env ?? process.env
  const tokenVariable = options.tokenVariable ?? "MCP_HTTP_TOKEN"

  /** A blank value counts as unset, because Docker and copied `.env` files pass empty strings. */
  const read = (name: string): Option<string> =>
    Option(env[name])
      .map((value) => value.trim())
      .filter((value) => value !== "")

  const readList = (name: string, parse: (entry: string) => Option<string>) => {
    const entries = List(
      read(name).fold<ReadonlyArray<string>>(
        () => [],
        (value) => value.split(","),
      ),
    )
      .map((entry) => entry.trim())
      .filter((entry) => entry !== "")
    return {
      ignored: entries
        .filter((entry) => parse(entry).isNone())
        .map((entry) => `${name}: ${entry}`)
        .toArray(),
      values: entries.flatMap((entry) => parse(entry).toList()).toArray(),
    }
  }

  const configured = read(tokenVariable)
  const optedOut = read("HTTP_ALLOW_UNAUTHENTICATED").contains("true")
  const hosts = readList("HTTP_ALLOWED_HOSTS", hostnameOf)
  const origins = readList("HTTP_ALLOWED_ORIGINS", originOf)
  const rules: Rules = {
    allowedHosts: hosts.values,
    allowedOrigins: origins.values,
    endpoint: options.endpoint ?? "/mcp",
    token: configured.orElse(() => (optedOut ? Option.none() : Option(randomHex()))),
  }

  const describeOpen = (host: string): ReadonlyArray<string> => [
    "[Auth] Warning: HTTP_ALLOW_UNAUTHENTICATED=true, so no token is required.",
    `[Auth] Warning: anyone who can reach this port can use every tool${Option(options.risk).fold(
      () => "",
      (risk) => `, ${risk}`,
    )}.`,
    ...(LOOPBACK_HOSTS.includes(host)
      ? []
      : [`[Auth] Warning: the server listens on ${host}, so other machines may be able to reach it.`]),
  ]

  const describeToken = (token: string): ReadonlyArray<string> => [
    ...(token.length < SHORT_TOKEN
      ? [`[Auth] Warning: ${tokenVariable} is short enough to guess. Use a random one: openssl rand -hex 32`]
      : []),
    ...configured.fold<ReadonlyArray<string>>(
      () => [
        `[Auth] Generated a token, new at every start: ${token}`,
        `[Auth] Set ${tokenVariable} to keep one token across restarts.`,
      ],
      () =>
        optedOut
          ? [`[Auth] Warning: HTTP_ALLOW_UNAUTHENTICATED=true is ignored, because ${tokenVariable} is set.`]
          : [],
    ),
    "[Auth] Clients must send: Authorization: Bearer <token>",
  ]

  return {
    authenticate: (request) =>
      Option(request)
        .flatMap((given) => refuse(given, rules))
        .fold<Promise<Record<string, unknown>>>(
          () => Promise.resolve({ authorized: true }),
          // somamcp serves a rejected Response as it is.
          (response) => Promise.reject(response),
        ),
    cors: rules.allowedOrigins.length > 0 ? { origin: [...rules.allowedOrigins] } : false,
    describe: (host = "localhost") => [
      ...[...hosts.ignored, ...origins.ignored].map(
        (entry) => `[Auth] Warning: ignored an entry that could not be read. ${entry}`,
      ),
      ...rules.token.fold(() => describeOpen(host), describeToken),
    ],
  }
}
