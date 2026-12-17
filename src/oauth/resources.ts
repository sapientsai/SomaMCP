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

  return { forGrant, forSignIn, known, opens }
}
