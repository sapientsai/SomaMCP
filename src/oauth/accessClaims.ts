// What an access token says about its user: the caller's `accessTokenClaims`, or else the claims the
// `claims` setting copies from the provider's tokens.
//
// Like `acceptSignIn` (acceptance.ts), the hook has outcomes that must stay apart: claims, a refusal, and
// a failure, which says nothing about the user. A hook whose answer can't be used has failed.
import type { Either } from "functype"
import { Left, Option, Right, Try } from "functype"

import type { Logger } from "../types/server.js"
import { type ClaimsCopier, idTokenClaims, RESERVED } from "./claims.js"
import { OAuthError as Errors, type OAuthError } from "./errors.js"
import type { UpstreamTokens } from "./records.js"

/**
 * Who an access token is for, and how the server knows them.
 *
 * - `via: "sign-in"` — someone signed in with the provider. `claims` are the id token's, or `{}` without
 *   one, and `tokens` are the provider's: keep them out of logs and out of the claims you return.
 * - `via: "assertion"` — an issuer in `identityAssertions` vouched for them, and nothing else decides whether
 *   they get in: `acceptSignIn` doesn't run. `claims` are the assertion's, with its signature and every
 *   rule checked, and `issuer` is its `iss`. Return a `sub`: the one the person's sign-ins have. None of the
 *   assertion's claims reach the token unless you return them. Never match a person by an `email` unless
 *   you have verified that address or its domain yourself: whoever runs an issuer can put any there.
 *
 * `clientId` is the client, and `resource` the MCP server the token will open, as in `SignInContext`.
 */
export type AccessTokenUser =
  | {
      readonly claims: Readonly<Record<string, unknown>>
      readonly clientId: string
      readonly resource: string
      readonly tokens: Readonly<UpstreamTokens>
      readonly via: "sign-in"
    }
  | {
      readonly claims: Readonly<Record<string, unknown>>
      readonly clientId: string
      readonly issuer: string
      readonly resource: string
      readonly via: "assertion"
    }

/** The claims the token carries, or why this user gets none. */
export type AccessTokenAnswer = { readonly claims: Readonly<Record<string, unknown>> } | { readonly refuse: string }

/**
 * `signal` aborts when the time for the answer is up, so pass it on to what the hook waits for. Only an
 * assertion's exchange has such a limit (8 seconds in all). A sign-in and a refresh wait for as long as the
 * hook takes and bring no signal, so give them a limit: `signal ?? AbortSignal.timeout(5_000)`.
 */
export type AccessTokenContext = { readonly signal?: AbortSignal }

export type AccessTokenClaims = (
  user: AccessTokenUser,
  context: AccessTokenContext,
) => AccessTokenAnswer | Promise<AccessTokenAnswer>

type Claims = Readonly<Record<string, unknown>>

export type ClaimsOutcome =
  | { readonly _tag: "Granted"; readonly access: Option<Claims>; readonly refresh: Option<Claims> }
  /** The hook refused the user. */
  | { readonly _tag: "Refused"; readonly reason: string }
  /** The token needs a `sub`, and neither the hook nor the id token has one. */
  | { readonly _tag: "NoSubject" }

/** Right: what to put in the tokens, or why not. Left: the hook itself failed, so nothing may be issued. */
export type ClaimsSource = (signIn: {
  clientId: string
  resource: string
  tokens: UpstreamTokens
}) => Promise<Either<OAuthError, ClaimsOutcome>>

/** The same for an identity assertion, which has no provider tokens and gets no refresh token. */
export type AssertionClaimsSource = (
  assertion: {
    claims: Claims
    clientId: string
    issuer: string
    resource: string
  },
  signal: AbortSignal,
) => Promise<Either<OAuthError, ClaimsOutcome>>

/** Asks the hook. Right: its answer, usable. Left: why it isn't, which is a failure and not a refusal. */
const askHook = async (
  ask: AccessTokenClaims,
  user: AccessTokenUser,
  context: AccessTokenContext,
): Promise<Either<unknown, AccessTokenAnswer>> =>
  // Inside `then`, so a hook that throws is handled as one that rejects, and so is an answer that
  // throws when it is read, such as from a getter.
  (
    await Try.fromPromise(
      Promise.resolve()
        .then(() => ask(user, context))
        .then(readAnswer),
    )
  ).fold<Either<unknown, AccessTokenAnswer>>(
    (error) => Left(error),
    (answer) => answer,
  )

const hookFailed = (logger: Pick<Logger, "error">, why: unknown): Either<OAuthError, ClaimsOutcome> => {
  logger.error("[somamcp/oauth] accessTokenClaims failed, so nothing was issued:", why)
  return Left(Errors.signInUnchecked())
}

/** Whether `why` is only the hook stopping when its time was up, which the give-up has logged already. */
const isStopped = (why: unknown, signal: AbortSignal): boolean =>
  signal.aborted && (why === signal.reason || (why instanceof Error && why.name === "AbortError"))

export const createAssertionClaims =
  (ask: AccessTokenClaims, logger: Pick<Logger, "error">): AssertionClaimsSource =>
  async (assertion, signal) =>
    (await askHook(ask, { ...assertion, via: "assertion" }, { signal })).fold(
      (why) => (isStopped(why, signal) ? Left(Errors.assertionUnchecked()) : hookFailed(logger, why)),
      (usable) =>
        Right<OAuthError, ClaimsOutcome>(
          "refuse" in usable
            ? { _tag: "Refused", reason: usable.refuse }
            : isText(usable.claims.sub)
              ? { _tag: "Granted", access: Option(usable.claims), refresh: Option.none() }
              : { _tag: "NoSubject" },
        ),
    )

const isPlain = (value: unknown): value is Claims =>
  typeof value === "object" && value !== null && !Array.isArray(value)

const isText = (value: unknown): value is string => typeof value === "string" && value !== ""

/** The answer as the token will hold it, or what is wrong with it. Never includes a claim's value. */
const readAnswer = (answer: unknown): Either<string, AccessTokenAnswer> => {
  if (typeof answer !== "object" || answer === null) return Left("it returned neither claims nor a refusal")
  const { claims, refuse } = answer as { claims?: unknown; refuse?: unknown }
  if (refuse !== undefined)
    return typeof refuse === "string"
      ? Right({ refuse })
      : Left("its refusal is not a string, which the client is shown")
  if (!isPlain(claims)) return Left("it returned neither claims nor a refusal")
  // Through JSON now, so a value JSON can't hold fails here and not once the code is spent.
  return Try(() => JSON.parse(JSON.stringify(claims)) as unknown)
    .toEither("its claims can't be written as JSON")
    .flatMap((written) => {
      // A `toJSON` of its own can turn it into anything.
      if (!isPlain(written)) return Left("it returned neither claims nor a refusal")
      const reserved = Object.keys(written).filter((name) => RESERVED.contains(name))
      if (reserved.length > 0) return Left(`it returned ${reserved.join(", ")}, which the server sets itself`)
      if (written.sub !== undefined && !isText(written.sub)) return Left("its sub is not a non-empty string")
      return Right({ claims: written })
    })
}

export type ClaimsSettings = {
  /** Copies claims from the provider's tokens, when there is no hook. */
  copyClaims: ClaimsCopier
  hook: Option<AccessTokenClaims>
  /** Whether an access token must name its user in `sub`: those signed with `accessTokenKeys` do (RFC 9068 §2.2). */
  needsSubject: boolean
  /** The id token claim to use for `sub` when the hook gives none. */
  subjectClaim: string
}

export const createClaimsSource = (
  { copyClaims, hook, needsSubject, subjectClaim }: ClaimsSettings,
  logger: Pick<Logger, "error">,
): ClaimsSource => {
  const withSubject = (
    claims: Option<Claims>,
    subject: Option<string>,
    refresh: Option<Claims>,
  ): Either<OAuthError, ClaimsOutcome> => {
    if (!needsSubject) return Right({ _tag: "Granted", access: claims, refresh })
    return subject.fold<Either<OAuthError, ClaimsOutcome>>(
      () => Right({ _tag: "NoSubject" }),
      (sub) => Right({ _tag: "Granted", access: Option({ ...claims.getOrElse(() => ({})), sub }), refresh }),
    )
  }

  return async ({ clientId, resource, tokens }) => {
    const identity = Option(tokens.idToken)
      .map(idTokenClaims)
      .getOrElse(() => ({}))
    const known = Option(identity[subjectClaim]).filter(isText) as Option<string>
    return hook.fold(
      () => {
        const copied = copyClaims({ accessToken: tokens.accessToken, idToken: tokens.idToken })
        return Promise.resolve(withSubject(copied, known, copied))
      },
      async (ask) =>
        (await askHook(ask, { claims: identity, clientId, resource, tokens, via: "sign-in" }, {})).fold(
          (why) => hookFailed(logger, why),
          (usable) =>
            "refuse" in usable
              ? Right<OAuthError, ClaimsOutcome>({ _tag: "Refused", reason: usable.refuse })
              : withSubject(
                  Option(usable.claims),
                  (Option(usable.claims.sub).filter(isText) as Option<string>).orElse(() => known),
                  Option.none(),
                ),
        ),
    )
  }
}
