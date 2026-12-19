// `private_key_jwt`: a client proves who it is by signing a short JWT with its own key (RFC 7523 §2.2, §3).
// Only for a client known by its document (clientDocuments.ts), which says where its keys are.
import type { Either } from "functype"
import { Left, Option, Right, Try } from "functype"
import type { JSONWebKeySet } from "jose"

import type { Logger } from "../types/server.js"
import { type Assertion, readKeySet, verifyAssertion } from "./assertions.js"
import { OAuthError as Errors, type OAuthError } from "./errors.js"
import type { ClientDocument, Records } from "./records.js"
import type { RemoteCache } from "./remoteCache.js"

const ASSERTION_TYPE = "urn:ietf:params:oauth:client-assertion-type:jwt-bearer"

/** Claude's says `client-authentication+jwt`. Any other is a token made for something else. */
const TYPES = ["client-authentication+jwt", "jwt", ""]

/** What the request says: `client_assertion` and `client_assertion_type`. */
export type ClientAssertion = { readonly assertion: string; readonly type: string }

export type ClientAuthenticationSettings = {
  /** The server's issuer, which the assertion must name as its audience. */
  readonly issuer: string
  /** Whether a client's keys may be fetched from a URL: asked each time, since the list can change. */
  readonly takesKeysFrom: (url: string) => boolean
  /** For each fetch of a client's keys. */
  readonly timeoutMs?: number
}

const refuse = (reason: string): OAuthError =>
  Errors.clientNotAuthenticated(`The client_assertion can't be accepted: ${reason}.`)

export const createClientAuthentication = (
  { issuer, takesKeysFrom, timeoutMs }: ClientAuthenticationSettings,
  cache: RemoteCache,
  records: Records,
  logger: Pick<Logger, "error">,
) => {
  const keysOf =
    (client: ClientDocument) =>
    (again: boolean): Promise<Either<OAuthError, JSONWebKeySet>> =>
      Option(client.jwksUri).foldAsync<Either<OAuthError, JSONWebKeySet>>(
        () =>
          Promise.resolve(
            readKeySet(client.jwks).toEither(Errors.clientNotAuthenticated("The client's document names no keys.")),
          ),
        (url) =>
          takesKeysFrom(url)
            ? cache.load(url, { again, read: readKeySet, timeoutMs })
            : Promise.resolve(
                Left(Errors.clientNotAuthenticated("This server does not accept keys from the client's jwks_uri.")),
              ),
      )

  /** The last check, so an assertion that fails another one can still be used. */
  const useOnce = async (clientId: string, { deadUntil, jti }: Assertion): Promise<Either<OAuthError, void>> =>
    (await Try.fromPromise(records.usedAssertions.claim({ jti, kind: "client", signer: clientId }, deadUntil))).fold(
      // Never let through: a store that can't answer may have seen it before.
      (error) => {
        logger.error("[somamcp/oauth] could not record a client_assertion as used, so it was refused:", error)
        return Left<OAuthError, void>(Errors.assertionUnchecked())
      },
      (isFirst) =>
        isFirst ? Right<OAuthError, void>(undefined) : Left<OAuthError, void>(refuse("it was already used")),
    )

  /** Nothing when `given` proves the request is from `client`, and why not otherwise. */
  const authenticate = async (client: ClientDocument, given: ClientAssertion): Promise<Either<OAuthError, void>> => {
    if (!client.authMethods.includes("private_key_jwt"))
      return Left(Errors.clientNotAuthenticated("The client's document does not offer private_key_jwt."))
    if (given.type !== ASSERTION_TYPE)
      return Left(Errors.clientNotAuthenticated(`The client_assertion_type must be ${ASSERTION_TYPE}.`))
    const verified = await verifyAssertion(given.assertion, {
      audience: issuer,
      issuer: client.clientId,
      keys: keysOf(client),
      refuse,
      types: TYPES,
    })
    return verified
      .filterOrElse(
        ({ claims }) => claims.sub === client.clientId,
        () => refuse("its sub is not the client_id"),
      )
      .foldAsync<Either<OAuthError, void>>(
        (problem) => Left(problem),
        (assertion) => useOnce(client.clientId, assertion),
      )
  }

  return { authenticate }
}

export type ClientAuthentication = ReturnType<typeof createClientAuthentication>
