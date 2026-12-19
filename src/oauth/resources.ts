// Which MCP server a token is for (RFC 8707). One sign-in server can issue tokens for several MCP
// servers; with `resources` configured, each token's `aud` names the one it was asked for, and
// opens no other.
//
// With no list, the `resource` parameter is ignored and `aud` is the issuer, as it always was:
// clients send `resource` whether or not a server reads it.
//
// A token whose `aud` is the issuer (FastMCP's, and every one issued before the list was set) opens
// this server alone, as it did before. A refresh may name this server's own endpoint and nothing
// else: that ties the sign-in to the endpoint when it is on the list, and keeps the issuer when not.
import type { Either } from "functype"
import { Left, List, Option, Right, Try } from "functype"

import { OAuthError as Errors, type OAuthError } from "./errors.js"

/**
 * A resource URI in the form two spellings of it share: scheme and host in lower case, no default
 * port, and no trailing slash, as the MCP spec asks. None for anything but an absolute http(s) URI
 * with no fragment (RFC 8707 §2) and no credentials.
 */
export const canonicalResource = (uri: string): Option<string> =>
  Try(() => new URL(uri))
    .toOption()
    .filter((url) => (url.protocol === "https:" || url.protocol === "http:") && !uri.includes("#"))
    .filter((url) => url.username === "" && url.password === "")
    .map((url) => `${url.origin}${url.pathname.endsWith("/") ? url.pathname.slice(0, -1) : url.pathname}${url.search}`)

/** Whether two URLs name the same MCP server. False when either isn't one. */
export const sameResource = (a: string, b: string): boolean => {
  const left = canonicalResource(a)
  return left.isSome() && left.contains(canonicalResource(b).getOrElse(() => ""))
}

/** The MCP endpoint's own URL: what the server's protected resource metadata calls `resource`. */
export const resourceFor = (issuer: string, endpoint: string): string => `${issuer.replace(/\/+$/, "")}${endpoint}`

const OWN = "An identity assertion can't open this server's own MCP endpoint. Sign in there instead."

export type Resources = ReturnType<typeof createResources>

/**
 * `ownEndpoint` is this server's MCP path, read on each use because `start()` can move it. None until
 * the server mounts the provider's routes, and then only the issuer names this server.
 */
export const createResources = (
  issuer: string,
  configured: Option<ReadonlyArray<string>>,
  ownEndpoint: () => Option<string>,
) => {
  const list = List(configured.getOrElse(() => []))

  /** The list's own spelling of `uri`, which is what goes into `aud`. */
  const listed = (uri: string): Option<string> => list.find((resource) => sameResource(resource, uri))

  const isOwn = (uri: string): boolean =>
    sameResource(uri, issuer) || ownEndpoint().exists((endpoint) => sameResource(uri, resourceFor(issuer, endpoint)))

  /** Whether `aud` is one this server still issues: the issuer, or a resource on the list. */
  const known = (aud: string): boolean => aud === issuer || listed(aud).isSome()

  /** Whether a token for `aud` opens the MCP server at `at`, or this server when `at` is none. */
  const opens = (aud: string, at: Option<string>): boolean =>
    known(aud) &&
    at
      .filter((uri) => !isOwn(uri))
      .fold(
        () => aud === issuer || isOwn(aud),
        (uri) => sameResource(aud, uri),
      )

  const single = (asked: ReadonlyArray<string>): Either<OAuthError, Option<string>> =>
    asked.length > 1
      ? Left(Errors.invalidTarget("Send one resource: a token is for a single server."))
      : Right(Option(asked[0]))

  /** The `aud` for a sign-in that asked for `asked`. */
  const forSignIn = (asked: ReadonlyArray<string>): Either<OAuthError, string> =>
    configured.fold(
      () => Right<OAuthError, string>(issuer),
      () =>
        single(asked).flatMap((resource) =>
          resource.fold(
            () => Left<OAuthError, string>(Errors.invalidTarget("The request needs a resource: the MCP server's URL.")),
            (uri) => listed(uri).toEither(Errors.invalidTarget("This server does not issue tokens for that resource.")),
          ),
        ),
    )

  /**
   * The `aud` for tokens issued from a code or refresh token for `granted`. A request that names no
   * resource keeps it; one that names another is refused, so neither can change which server it opens.
   */
  const forGrant = (granted: string, asked: ReadonlyArray<string>): Either<OAuthError, string> =>
    configured.fold(
      () => Right<OAuthError, string>(granted),
      () =>
        single(asked).flatMap((resource) =>
          resource.fold(
            () => Right<OAuthError, string>(granted),
            (uri) =>
              opens(granted, Option(uri))
                ? Right<OAuthError, string>(listed(uri).getOrElse(() => granted))
                : Left<OAuthError, string>(Errors.invalidTarget("That resource is not the one this sign-in is for.")),
          ),
        ),
    )

  /**
   * The `aud` for a token got with an identity assertion, whose `resource` claim is `claim`. Every server the
   * claim names must be on the list, and a request picks one of them, or any on the list without a claim.
   * When neither settles it, it is the only resource there is, or `fallback`: never a guess. This server's
   * own endpoint is refused, since a token with no provider's behind it opens nothing here.
   */
  const forAssertion = (
    claim: unknown,
    asked: ReadonlyArray<string>,
    fallback: Option<string>,
  ): Either<OAuthError, string> => {
    const bad = (reason: string): Either<OAuthError, string> =>
      Left(Errors.invalidGrant(`The assertion can't be accepted: ${reason}.`))
    const named: ReadonlyArray<unknown> = claim === undefined ? [] : Array.isArray(claim) ? claim : [claim]
    if (claim !== undefined && named.length === 0) return bad("its resource is empty")
    const claimed = List(named.map((uri) => (typeof uri === "string" ? listed(uri) : Option.none<string>())))
    if (claimed.exists((uri) => uri.isNone())) return bad("its resource names a server this one issues no tokens for")
    const allowed = claim === undefined ? list : list.filter((uri) => claimed.exists((c) => c.contains(uri)))

    const unasked = (): Either<OAuthError, string> =>
      (allowed.size === 1
        ? Option(allowed.toArray()[0])
        : fallback.flatMap(listed).filter((uri) => allowed.contains(uri))
      )
        .toEither(Errors.invalidTarget("The request needs a resource: several servers fit, and none is the default."))
        .filterOrElse(
          (uri) => !isOwn(uri),
          () => Errors.accessDenied(OWN),
        )

    return single(asked).flatMap((resource) =>
      resource.fold(unasked, (uri) =>
        listed(uri)
          .filter((found) => allowed.contains(found))
          .toEither(Errors.invalidTarget("This server does not issue tokens for that resource with this assertion."))
          .filterOrElse(
            (found) => !isOwn(found),
            () => Errors.invalidTarget(OWN),
          ),
      ),
    )
  }

  return { forAssertion, forGrant, forSignIn, known, opens }
}
