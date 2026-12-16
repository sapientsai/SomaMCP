// The server's own access and refresh tokens: HS256 JWTs (RFC 7519).
//
// The format is fixed by the tokens already in clients' hands. FastMCP signed them, so a
// token verifies here when it has the header {"alg":"HS256","typ":"JWT"}, carries `jti`,
// `exp`, `iss` and `aud`, and is signed with HMAC-SHA256 over the signing secret's raw UTF-8
// bytes. Tokens issued here add `token_use`, so an access token can't stand in for a refresh
// token or the other way round (RFC 8725 §3.12). FastMCP's tokens have none, so they are
// accepted in either role until the first refresh replaces them.
import type { Either } from "functype"
import { Left, Option, Ref, Right, Try } from "functype"

import { fromBase64Url, fromUtf8, randomBytes, toBase64Url, utf8 } from "../utils/bytes.js"
import { sameSecret } from "./secrets.js"

export type TokenUse = "access" | "refresh"

export type TokenClaims = {
  readonly [claim: string]: unknown
  readonly aud: string
  readonly client_id: string
  readonly exp: number
  readonly iat: number
  readonly iss: string
  readonly jti: string
  readonly scope: ReadonlyArray<string>
  readonly token_use?: unknown
}

export type TokenToIssue = {
  /** Who the token is for: the issuer, or the resource it was asked for (resources.ts). */
  audience: string
  clientId: string
  /** Claims copied from the upstream tokens. They never replace the claims above. */
  extraClaims?: Record<string, unknown>
  lifetime: number
  scope: ReadonlyArray<string>
  use: TokenUse
}

export type JwtSigner = {
  issue: (token: TokenToIssue) => Promise<{ jti: string; token: string }>
  /**
   * The claims of a token this server issued and that has not expired, or why not. Its `aud` is one
   * the server issues, which may be another MCP server's: the caller checks it is the one it expects.
   */
  verify: (token: string) => Promise<Either<string, TokenClaims>>
}

const HEADER = { alg: "HS256", typ: "JWT" } as const
const encodedHeader = toBase64Url(utf8(JSON.stringify(HEADER)))

const decodeSegment = (segment: string): Option<Record<string, unknown>> =>
  Try(() => JSON.parse(fromUtf8(fromBase64Url(segment))) as unknown)
    .toOption()
    .filter((value) => typeof value === "object" && value !== null && !Array.isArray(value))
    .map((value) => value as Record<string, unknown>)

/** A JWT's claims, read without checking its signature. Only for tokens from a trusted party. */
export const readClaims = (token: string): Option<Record<string, unknown>> => {
  const segments = token.split(".")
  return segments.length === 3 ? decodeSegment(segments[1] ?? "") : Option.none()
}

const nowSeconds = (): number => Math.floor(Date.now() / 1000)

const checkClaims =
  (issuer: string, issuesFor: (audience: string) => boolean) =>
  (claims: Record<string, unknown>): Either<string, TokenClaims> => {
    if (typeof claims.exp !== "number" || claims.exp <= nowSeconds()) return Left("expired")
    if (claims.iss !== issuer) return Left("wrong issuer")
    if (typeof claims.aud !== "string" || !issuesFor(claims.aud)) return Left("wrong audience")
    if (typeof claims.jti !== "string" || claims.jti === "") return Left("no token id")
    return Right(claims as TokenClaims)
  }

/** Whether a token may be used as `use`: it says so, or it predates `token_use` (FastMCP's). */
export const usableAs =
  (use: TokenUse) =>
  (claims: TokenClaims): boolean =>
    claims.token_use === undefined || claims.token_use === use

/**
 * Signs and verifies tokens issued by `issuer`, the server's base URL. `issuesFor` says which
 * audiences are the server's to issue: itself only, unless it has `resources`.
 */
export const createJwtSigner = (
  issuer: string,
  secret: string,
  issuesFor: (audience: string) => boolean = (audience) => audience === issuer,
): JwtSigner => {
  // Imported on first use, not here: workerd refuses crypto work outside a request, and a
  // Worker builds its server at module scope.
  const imported = Ref(Option.none<Promise<CryptoKey>>())
  const key = (): Promise<CryptoKey> =>
    imported.get().getOrElse(() => {
      const made = crypto.subtle.importKey("raw", utf8(secret), { hash: "SHA-256", name: "HMAC" }, false, ["sign"])
      imported.set(Option(made))
      return made
    })
  const signature = async (input: string): Promise<string> =>
    toBase64Url(new Uint8Array(await crypto.subtle.sign("HMAC", await key(), utf8(input))))

  const issue = async ({ audience, clientId, extraClaims, lifetime, scope, use }: TokenToIssue) => {
    const iat = nowSeconds()
    const jti = toBase64Url(randomBytes(16))
    const claims = {
      aud: audience,
      client_id: clientId,
      exp: iat + lifetime,
      iat,
      iss: issuer,
      jti,
      scope,
      ...extraClaims,
      token_use: use,
    }
    const payload = toBase64Url(utf8(JSON.stringify(claims)))
    return { jti, token: `${encodedHeader}.${payload}.${await signature(`${encodedHeader}.${payload}`)}` }
  }

  const verify = async (token: string): Promise<Either<string, TokenClaims>> => {
    const segments = token.split(".")
    if (segments.length !== 3) return Left("not a JWT")
    const [header, payload, sig] = segments as [string, string, string]
    if (!sameSecret(sig, await signature(`${header}.${payload}`))) return Left("bad signature")
    const algorithm = decodeSegment(header).map((h) => h.alg)
    if (!algorithm.exists((alg) => alg === HEADER.alg)) return Left("unsupported algorithm")
    return decodeSegment(payload).fold(
      () => Left<string, TokenClaims>("unreadable claims"),
      checkClaims(issuer, issuesFor),
    )
  }

  return { issue, verify }
}
