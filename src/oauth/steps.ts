// A step between the provider's sign-in and the client's code, such as connecting another account:
// the caller's `afterSignIn`. While it answers with a response, the sign-in is paused and that
// response is what the user sees. `/oauth/resume` asks again, and the code is issued only once
// `afterSignIn` has nothing left to ask. So going to the resume URL early skips nothing.
//
// A server with this step keeps each sign-in to the browser that started it, with a cookie set at
// /oauth/authorize. Without that, someone could sign in as themselves, send another person the
// unopened callback or vendor link, and have that person's account connected to their own.
import type { Either } from "functype"
import { Left, List, Option, Right, Try } from "functype"

import type { Logger } from "../types/server.js"
import type { SignInContext } from "./acceptance.js"
import { OAuthError as Errors, type OAuthError } from "./errors.js"
import { sameSecret } from "./secrets.js"

/**
 * A sign-in that `acceptSignIn` let through and whose code isn't issued yet.
 *
 * - `claims` — the id token's claims. `{}` when the server's scopes leave out `openid`: there is then
 *   nothing to tell one person from another, so don't key an account by it. With `openid`, a sign-in
 *   without an id token is refused before this.
 * - `resumeUrl` — where to send the browser when the step is done.
 * - `transactionId` — names the sign-in to `pausedSignIn`. Use it as the `state` of the step's own
 *   OAuth request.
 */
export type SignInStep = SignInContext & {
  readonly claims: Readonly<Record<string, unknown>>
  readonly resumeUrl: string
  readonly transactionId: string
}

/** What to show the user before the client gets its code, or `undefined` when nothing is left to ask. */
// eslint-disable-next-line functype/prefer-option -- consumer-facing callback; see the note in types/core.ts on why public types stay plain
export type AfterSignIn = (step: SignInStep) => Response | undefined | Promise<Response | undefined>

/** Right: what to show, if anything. Left: the step itself failed, so no code may be issued. */
export type NextStep = (step: SignInStep) => Promise<Either<OAuthError, Option<Response>>>

/** By shape, not `instanceof`: a runtime or a Node adapter can hold more than one `Response` class. */
const isResponse = (given: unknown): boolean =>
  typeof given === "object" && given !== null && "headers" in given && "status" in given && "body" in given

export const createNextStep =
  (after: AfterSignIn, logger: Pick<Logger, "error">): NextStep =>
  async (step) =>
    // Inside `then`, so a step that throws is handled as one that rejects.
    (await Try.fromPromise(Promise.resolve().then(() => after(step)))).fold(
      (error) => {
        // Only logged: its message can name a host or a store key.
        logger.error("[somamcp/oauth] afterSignIn failed, so no code was issued:", error)
        return Left<OAuthError, Option<Response>>(Errors.stepFailed())
      },
      (response) => {
        if (Option(response).exists((given) => !isResponse(given))) {
          logger.error("[somamcp/oauth] afterSignIn returned something other than a Response, so no code was issued.")
          return Left<OAuthError, Option<Response>>(Errors.stepFailed())
        }
        return Right<OAuthError, Option<Response>>(Option(response))
      },
    )

/**
 * The cookie that ties a sign-in to its browser. One per sign-in, so two tabs don't disturb each
 * other. `Lax`, because the provider and the vendor send the browser back from another site.
 * `__Host-` stops a sibling subdomain from setting it, and needs https.
 */
export const createBrowserCookie = (issuer: string) => {
  const secure = new URL(issuer).protocol === "https:"
  const nameFor = (id: string): string => `${secure ? "__Host-" : ""}somamcp-sign-in-${id}`

  return {
    /** Whether `header`, a request's `Cookie`, holds `secret` for the sign-in `id`. */
    holds: (header: string, id: string, secret: string): boolean =>
      List(header.split(";"))
        .map((pair) => pair.trim())
        .find((pair) => pair.startsWith(`${nameFor(id)}=`))
        .exists((pair) => sameSecret(pair.slice(nameFor(id).length + 1), secret)),
    set: (id: string, secret: string, maxAge: number): string =>
      `${nameFor(id)}=${secret}; Max-Age=${maxAge}; Path=/; HttpOnly; SameSite=Lax${secure ? "; Secure" : ""}`,
  }
}
