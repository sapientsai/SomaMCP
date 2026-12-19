// The upstream provider (Microsoft Entra ID, or any OAuth 2.0 server): where the user signs
// in, and the token endpoint the server calls on their behalf.
import type { Either } from "functype"
import { Left, List, Option, Right, Try } from "functype"
import { Http, type HttpError } from "functype/fetch"
import { z } from "zod"

import type { Logger } from "../types/server.js"
import { toBase64, utf8 } from "../utils/bytes.js"
import { within } from "./budget.js"
import { OAuthError } from "./errors.js"
import type { UpstreamTokens } from "./records.js"

export type UpstreamConfig = {
  /** Where the user signs in. */
  authorizationEndpoint: string
  /** How the server authenticates to the token endpoint. Defaults to HTTP Basic. */
  clientAuthentication?: "client_secret_basic" | "client_secret_post"
  clientId: string
  clientSecret: string
  /** Extra query parameters for the sign-in URL, such as `prompt`. They cannot replace the OAuth ones. */
  extraAuthorizationParams?: Record<string, string>
  /** Shown to the user, as in "You'll sign in with Microsoft next". */
  name: string
  /**
   * The form two spellings of one scope share, for comparing the scopes the provider reports
   * granted with the server's list and a client's request. Defaults to the scope unchanged.
   * The Azure provider lower-cases it and drops `https://graph.microsoft.com/`.
   */
  scopeKey?: (scope: string) => string
  /** How long to wait for the token endpoint. Defaults to 10 seconds. */
  timeoutMs?: number
  tokenEndpoint: string
}

export type Upstream = {
  /** The sign-in URL for one pending authorization. */
  authorizationUrl: (request: {
    challenge: string
    redirectUri: string
    scope: ReadonlyArray<string>
    state: string
  }) => string
  exchangeCode: (request: {
    code: string
    redirectUri: string
    scope: ReadonlyArray<string>
    verifier: string
  }) => Promise<Either<OAuthError, UpstreamTokens>>
  /** New upstream tokens for a refresh token. Keeps the old refresh token when the provider does not rotate it. */
  refresh: (refreshToken: string, scope: Option<string>) => Promise<Either<OAuthError, UpstreamTokens>>
}

const DEFAULT_TIMEOUT_MS = 10_000

/** Parameters the server sets on the sign-in URL itself; `extraAuthorizationParams` cannot touch them. */
const OWN_PARAMETERS = List([
  "client_id",
  "code_challenge",
  "code_challenge_method",
  "redirect_uri",
  "response_type",
  "scope",
  "state",
])

const positiveInteger = z.coerce.number().int().positive()

const tokenResponseSchema = z.object({
  access_token: z.string().min(1),
  expires_in: positiveInteger.optional(),
  id_token: z.string().optional(),
  refresh_expires_in: positiveInteger.optional(),
  refresh_token: z.string().optional(),
  scope: z.string().optional(),
  token_type: z.string().optional(),
})
type TokenResponse = z.infer<typeof tokenResponseSchema>

const errorResponseSchema = z.object({ error: z.string().min(1), error_description: z.string().optional() })

/** A form-encoded body as an object, without empty values (GitHub answers with these). */
const formFields = (text: string): Record<string, string> =>
  Object.fromEntries([...new URLSearchParams(text)].filter(([, value]) => value !== ""))

/** A token response, JSON or form-encoded, or none when it is not a valid one. */
export const parseTokenResponse = async (response: Response): Promise<Option<TokenResponse>> => {
  const contentType = (response.headers.get("content-type") ?? "").toLowerCase()
  const form = contentType.includes("application/x-www-form-urlencoded")
  const decodeBody = (text: string): Option<unknown> =>
    form ? Option<unknown>(formFields(text)) : Try(() => JSON.parse(text) as unknown).toOption()
  const fields = (await Try.fromPromise(response.text())).toOption().flatMap(decodeBody)
  return fields.flatMap((value) => {
    const parsed = tokenResponseSchema.safeParse(value)
    return parsed.success ? Option(parsed.data) : Option.none<TokenResponse>()
  })
}

/** The provider's OAuth error, relayed, or a plain failure when its error body is not one. */
const failureFrom = (status: number, body: string): OAuthError =>
  Try(() => JSON.parse(body) as unknown)
    .toOption()
    .flatMap((value) => {
      const error = errorResponseSchema.safeParse(value)
      return error.success ? Option(error.data) : Option.none<z.infer<typeof errorResponseSchema>>()
    })
    .fold(
      () => OAuthError.providerUnavailable(`The provider answered HTTP ${status}.`),
      (error) => OAuthError.providerRejected(error.error, Option(error.error_description)),
    )

const noAnswer = (): OAuthError => OAuthError.providerUnavailable("The provider did not answer in time.")

const isTimeout = (cause: unknown): boolean =>
  cause instanceof Error && (cause.name === "TimeoutError" || cause.name === "AbortError")

/**
 * Holds whatever `fetch` rejected with. Http passes a rejection that has a `_tag` through as
 * if it were its own error, so a custom fetch rejecting with `{ _tag: "HttpStatusError" }`
 * would read as the provider's answer. Wrapped, every rejection reaches us as a NetworkError.
 */
const REJECTED = Symbol("somamcp/oauth/fetch-rejection")
type Rejection = { readonly [REJECTED]: unknown }

const rejection = (reason: unknown): Rejection => ({ [REJECTED]: reason })

/** What `fetch` itself rejected with, or the cause as functype gave it. */
const originalCause = (cause: unknown): unknown =>
  typeof cause === "object" && cause !== null && REJECTED in cause ? (cause as Rejection)[REJECTED] : cause

export const createUpstream = (
  config: UpstreamConfig,
  options: {
    defaultAccessTokenLifetime: number
    fetch: (url: string, init: RequestInit) => Promise<Response>
    logger: Pick<Logger, "error">
  },
): Upstream => {
  const http = Http.client({
    // `then` also catches a fetch that throws before it returns a promise.
    fetch: (input, init) =>
      Promise.resolve()
        .then(() => options.fetch(String(input), init ?? {}))
        .catch((reason: unknown) => Promise.reject(rejection(reason))),
  })
  const basic = (config.clientAuthentication ?? "client_secret_basic") === "client_secret_basic"
  // RFC 6749 §2.3.1: each part is form-encoded before the pair is base64-encoded.
  const basicCredentials = toBase64(
    utf8(`${encodeURIComponent(config.clientId)}:${encodeURIComponent(config.clientSecret)}`),
  )

  const toTokens = (
    body: TokenResponse,
    scope: ReadonlyArray<string>,
    previousRefresh: Option<string>,
  ): UpstreamTokens => ({
    accessToken: body.access_token,
    expiresIn: body.expires_in ?? options.defaultAccessTokenLifetime,
    idToken: body.id_token,
    issuedAt: new Date(),
    refreshExpiresIn: body.refresh_expires_in,
    refreshToken: Option(body.refresh_token)
      .orElse(() => previousRefresh)
      .orUndefined(),
    scope: Option(body.scope)
      .filter((s) => s !== "")
      .map((s) => s.split(" "))
      .getOrElse(() => [...scope]),
    tokenType: body.token_type ?? "Bearer",
  })

  const requestTokens = (
    fields: Record<string, string>,
    scope: ReadonlyArray<string>,
    previousRefresh: Option<string>,
  ): Promise<Either<OAuthError, UpstreamTokens>> =>
    // Timed as well as aborted: a custom fetch may not heed the signal, and would hold the sign-in forever.
    within(
      (signal) => askForTokens(fields, scope, previousRefresh, signal),
      config.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      noAnswer,
    )

  const askForTokens = async (
    fields: Record<string, string>,
    scope: ReadonlyArray<string>,
    previousRefresh: Option<string>,
    signal: AbortSignal,
  ): Promise<Either<OAuthError, UpstreamTokens>> => {
    const unreachable = (cause: unknown): OAuthError => {
      // Once the time is up, the client has its answer, and what comes of the fetch is no news.
      if (signal.aborted || isTimeout(cause)) return noAnswer()
      options.logger.error("[somamcp/oauth] could not reach the token endpoint:", cause)
      return OAuthError.providerUnavailable("The provider could not be reached.")
    }
    const failure = (error: HttpError): OAuthError => {
      switch (error._tag) {
        case "HttpStatusError":
          return failureFrom(error.status, error.body)
        case "NetworkError":
          return unreachable(originalCause(error.cause))
        default:
          // parseAs "raw" decodes nothing, so this is never reached.
          return unreachable(error)
      }
    }

    // TODO(jordanburke/functype#686): pass the URLSearchParams itself once Http sends it as a form.
    // Until then Http would send it as JSON, so it goes as a string with its content type set here.
    const body = new URLSearchParams(
      basic ? fields : { ...fields, client_id: config.clientId, client_secret: config.clientSecret },
    ).toString()
    const sent = http.post<Response>(config.tokenEndpoint, {
      body,
      headers: {
        Accept: "application/json",
        "Content-Type": "application/x-www-form-urlencoded",
        ...(basic ? { Authorization: `Basic ${basicCredentials}` } : {}),
      },
      // The Response itself, so parseTokenResponse reads it as JSON or a form by its content type.
      parseAs: "raw",
      signal,
    })
    // run() keeps typed failures in a Left; anything it throws counts as unreachable, as before.
    const result = (await Try.fromPromise(sent.run())).fold(
      (thrown) => Left<OAuthError, Response>(unreachable(thrown)),
      (either) =>
        either.fold(
          (error) => Left<OAuthError, Response>(failure(error)),
          (response) => Right<OAuthError, Response>(response.data),
        ),
    )
    return result.foldAsync<Either<OAuthError, UpstreamTokens>>(
      (error) => Left(error),
      async (response) =>
        (await parseTokenResponse(response)).fold(
          () => Left(OAuthError.providerUnavailable("The provider sent a token response that could not be read.")),
          (tokens) => Right(toTokens(tokens, scope, previousRefresh)),
        ),
    )
  }

  return {
    authorizationUrl: ({ challenge, redirectUri, scope, state }) => {
      const url = new URL(config.authorizationEndpoint)
      Object.entries(config.extraAuthorizationParams ?? {})
        .filter(([name]) => !OWN_PARAMETERS.contains(name))
        .forEach(([name, value]) => url.searchParams.set(name, value))
      url.searchParams.set("client_id", config.clientId)
      url.searchParams.set("redirect_uri", redirectUri)
      url.searchParams.set("response_type", "code")
      url.searchParams.set("state", state)
      if (scope.length > 0) url.searchParams.set("scope", scope.join(" "))
      url.searchParams.set("code_challenge", challenge)
      url.searchParams.set("code_challenge_method", "S256")
      return url.toString()
    },

    exchangeCode: ({ code, redirectUri, scope, verifier }) =>
      requestTokens(
        { code, code_verifier: verifier, grant_type: "authorization_code", redirect_uri: redirectUri },
        scope,
        Option.none(),
      ),

    refresh: (refreshToken, scope) =>
      requestTokens(
        {
          grant_type: "refresh_token",
          refresh_token: refreshToken,
          ...scope.fold(
            () => ({}),
            (s) => ({ scope: s }),
          ),
        },
        [],
        Option(refreshToken),
      ),
  }
}
