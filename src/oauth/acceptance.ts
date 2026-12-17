// Whether to let an account in: the caller's `acceptSignIn`, asked at sign-in and again on every
// refresh.
//
// It has three outcomes, and they must stay apart. No reason accepts. A reason refuses: the sign-in
// fails, or the refresh ends the session. A check that throws or rejects, such as an account
// registry that didn't answer, says nothing about the account: nothing is issued, but the session
// is kept, so an outage doesn't sign out everyone who refreshes during it.
import type { Either } from "functype"
import { Left, Option, Right, Try } from "functype"

import type { Logger } from "../types/server.js"
import { idTokenClaims } from "./claims.js"
import { OAuthError as Errors, type OAuthError } from "./errors.js"
import type { UpstreamTokens } from "./records.js"

/**
 * What a sign-in or refresh is for.
 *
 * - `clientId` — the client the tokens are for. Anyone can register a client, so it names the app
 *   and proves nothing about it.
 * - `resource` — the MCP server the tokens will open: an entry of `resources`, spelled as it is there.
 *   It is `baseUrl` when `resources` is unset, and for a sign-in made before it was set. When the list
 *   holds both `baseUrl` and this server's own endpoint, a sign-in to this server can show either.
 * - `tokens` — the provider's tokens, the ones tools will see. Keep them out of logs.
 */
export type SignInContext = {
  readonly clientId: string
  readonly resource: string
  readonly tokens: Readonly<UpstreamTokens>
}

/** The reason to refuse the account, or `undefined` to accept it. */
export type AcceptSignIn = (
  claims: Readonly<Record<string, unknown>>,
  context: SignInContext,
  // eslint-disable-next-line functype/prefer-option -- consumer-facing callback; see the note in types/core.ts on why public types stay plain
) => string | undefined | Promise<string | undefined>

/** Right: the reason to refuse, if there is one. Left: the check itself failed, so nothing may be issued. */
export type SignInCheck = (idToken: string, context: SignInContext) => Promise<Either<OAuthError, Option<string>>>

export const createSignInCheck =
  (accept: AcceptSignIn, logger: Pick<Logger, "error">): SignInCheck =>
  async (idToken, context) =>
    // Inside `then`, so a check that throws is handled as one that rejects.
    (await Try.fromPromise(Promise.resolve().then(() => accept(idTokenClaims(idToken), context)))).fold(
      (error) => {
        // Only logged: its message can name a host or a store key.
        logger.error("[somamcp/oauth] acceptSignIn failed, so nothing was issued:", error)
        return Left<OAuthError, Option<string>>(Errors.signInUnchecked())
      },
      (reason) => Right<OAuthError, Option<string>>(Option(reason)),
    )
