// Checking a JWT that someone else signed: what a client signs to prove who it is (RFC 7523 §3). `jose`
// checks the signature. Tokens this server signs itself are in jwt.ts.
import type { Either } from "functype"
import { Left, Option, Right, Try } from "functype"
import { createLocalJWKSet, decodeProtectedHeader, errors, type JSONWebKeySet, type JWTPayload, jwtVerify } from "jose"
import { z } from "zod"

import type { OAuthError } from "./errors.js"

/** Never `none` or a shared secret: anyone can read the keys these are checked with. */
export const ALGORITHMS = ["ES256", "RS256"]

/** In seconds: how far the signer's clock may be from this one. */
export const SKEW = 60

/** In seconds: how far ahead an `exp` may be, with `SKEW` on top, which bounds how long its `jti` is remembered. */
const LONGEST = 3_600

export type Assertion = {
  readonly claims: JWTPayload
  /** When it can't be accepted any more, skew included: how long to remember its `jti`. */
  readonly deadUntil: Date
  readonly jti: string
}

export type AssertionRules = {
  /** This server's issuer: the one `aud` accepted, as a string or a list of one. */
  readonly audience: string
  readonly issuer: string
  /** The signer's keys. `again` asks for them anew, when they lack the one that signed. */
  readonly keys: (again: boolean) => Promise<Either<OAuthError, JSONWebKeySet>>
  /** How to refuse it. */
  readonly refuse: (reason: string) => OAuthError
  /** The header's `typ`, in lower case, without an `application/`. An empty one stands for a missing `typ`. */
  readonly types: ReadonlyArray<string>
}

const keySetSchema = z.object({ keys: z.array(z.record(z.string(), z.unknown())) })

/** A JWKS, or none when `body` isn't one. */
export const readKeySet = (body: unknown): Option<JSONWebKeySet> => {
  const parsed = keySetSchema.safeParse(body)
  return parsed.success ? Option(parsed.data as unknown as JSONWebKeySet) : Option.none()
}

/** A header's `typ` as `types` has it, or none when it is not text: a header can hold anything. */
const typeOf = (typ: unknown): Option<string> =>
  typ === undefined
    ? Option("")
    : Option(typ)
        .filter((value) => typeof value === "string")
        .map((value) =>
          String(value)
            .toLowerCase()
            .replace(/^application\//, ""),
        )

/** Why the claims can't be accepted, beyond what `jose` checks, if they can't. */
const problemWith = (claims: JWTPayload, audience: string, now: number): Option<string> => {
  const { aud, exp, iat, jti } = claims
  // jose accepts a list that holds the audience among others, and such a token works elsewhere too.
  if (Array.isArray(aud) && aud.length !== 1) return Option("its aud names more than one server")
  if (aud !== audience && !(Array.isArray(aud) && aud[0] === audience)) return Option("its aud is not this server")
  if (typeof exp !== "number") return Option("it has no exp")
  if (exp > now + LONGEST + SKEW) return Option("its exp is more than an hour ahead")
  if (typeof iat === "number" && iat > now + SKEW) return Option("its iat is in the future")
  if (typeof jti !== "string" || jti === "") return Option("it has no jti")
  return Option.none()
}

/** jose's reason, without the claims it carries. */
const reasonOf = (error: unknown): string =>
  error instanceof errors.JWTExpired
    ? "it has expired"
    : error instanceof errors.JWTClaimValidationFailed
      ? `its ${error.claim} is missing or wrong`
      : error instanceof errors.JWKSNoMatchingKey
        ? "none of the signer's keys matches it"
        : "its signature can't be verified"

/**
 * The assertion in `token`, once its signature and every rule check out. Whether its `jti` is new is the
 * caller's last question, so a request that fails another check doesn't use the assertion up.
 */
export const verifyAssertion = async (
  token: string,
  { audience, issuer, keys, refuse, types }: AssertionRules,
): Promise<Either<OAuthError, Assertion>> => {
  const typed = Try(() => decodeProtectedHeader(token))
    .toOption()
    .map(({ typ }) => typeOf(typ))
  if (typed.isNone()) return Left(refuse("it is not a JWT"))
  if (!typed.exists((typ) => typ.exists((name) => types.includes(name)))) return Left(refuse("its typ is wrong"))

  const check = (set: JSONWebKeySet) =>
    // Built inside the promise: jose throws on a set it can't read.
    Try.fromPromise(
      Promise.resolve().then(() =>
        jwtVerify(token, createLocalJWKSet(set), { algorithms: ALGORITHMS, clockTolerance: SKEW, issuer }),
      ),
    )

  const lacksKey = (error: unknown): boolean => error instanceof errors.JWKSNoMatchingKey

  const accept = (claims: JWTPayload): Either<OAuthError, Assertion> =>
    problemWith(claims, audience, Date.now() / 1000).fold<Either<OAuthError, Assertion>>(
      () =>
        Right({
          claims,
          // Rounded up: jose compares with the clock rounded down, so a fraction would outlast the record.
          deadUntil: new Date((Math.ceil(Number(claims.exp)) + SKEW) * 1000),
          jti: String(claims.jti),
        }),
      (reason) => Left(refuse(reason)),
    )

  const attempt = async (again: boolean): Promise<Either<OAuthError, Assertion>> =>
    (await keys(again)).foldAsync<Either<OAuthError, Assertion>>(
      (problem) => Left(problem),
      async (set) =>
        (await check(set)).foldAsync<Either<OAuthError, Assertion>>(
          // The signer may have started using a key since the set was fetched.
          (error) => (lacksKey(error) && !again ? attempt(true) : Promise.resolve(Left(refuse(reasonOf(error))))),
          ({ payload }) => Promise.resolve(accept(payload)),
        ),
    )

  return attempt(false)
}
