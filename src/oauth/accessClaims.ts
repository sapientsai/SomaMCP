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
 * - `via: "assertion"` — a trusted issuer vouched for them. The server doesn't accept assertions yet
 *   (#159, the JWT bearer grant); the case is here so a hook written now won't change when it does.
 *   Refuse it until you have decided whom to trust.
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

export type AccessTokenClaims = (user: AccessTokenUser) => AccessTokenAnswer | Promise<AccessTokenAnswer>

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
  const failed = (...why: unknown[]): Either<OAuthError, ClaimsOutcome> => {
    logger.error("[somamcp/oauth] accessTokenClaims failed, so nothing was issued:", ...why)
    return Left(Errors.signInUnchecked())
  }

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
        // Inside `then`, so a hook that throws is handled as one that rejects, and so is an answer that
        // throws when it is read, such as from a getter.
        (
          await Try.fromPromise(
            Promise.resolve()
              .then(() => ask({ claims: identity, clientId, resource, tokens, via: "sign-in" }))
              .then(readAnswer),
          )
        ).fold(
          (error) => failed(error),
          (answer) =>
            answer.fold(
              (problem) => failed(problem),
              (usable) =>
                "refuse" in usable
                  ? Right<OAuthError, ClaimsOutcome>({ _tag: "Refused", reason: usable.refuse })
                  : withSubject(
                      Option(usable.claims),
                      (Option(usable.claims.sub).filter(isText) as Option<string>).orElse(() => known),
                      Option.none(),
                    ),
            ),
        ),
    )
  }
}
