// The keys that sign access tokens a resource server can check by itself: ES256 or RS256, with the
// public halves served as a JWKS (RFC 7517). Opt-in: without them, every token is HS256 (jwt.ts).
//
// Only access tokens are signed with these. A refresh token has the same issuer and audience, so a
// resource server holding the JWKS would take one for an access token.
import { List, Map, Option, Ref, Set, Try } from "functype"

import { fromBase64Url, toBase64Url, utf8 } from "../utils/bytes.js"

/**
 * A key as a JWK (RFC 7517), with its own `kid` and its `alg`: `ES256` for an EC key on P-256, `RS256`
 * for an RSA key of 2048 bits or more.
 */
export type AccessTokenKey = {
  readonly [member: string]: unknown
  readonly alg: "ES256" | "RS256"
  readonly kid: string
}

/**
 * - `signing` — the private key that signs access tokens.
 * - `published` — keys that sign nothing here, but are in the JWKS and still accepted: the next key,
 *   before it signs, and the last one, until the tokens it signed have expired. A public JWK is enough.
 */
export type AccessTokenKeys = {
  readonly published?: ReadonlyArray<AccessTokenKey>
  readonly signing: AccessTokenKey
}

/** A public key as the JWKS shows it. */
export type PublicJwk = Readonly<Record<string, string>>

/** The public keys, as `/.well-known/jwks.json` serves them. */
export type Jwks = { readonly keys: ReadonlyArray<PublicJwk> }

type Algorithm = AccessTokenKey["alg"]

type KeyKind = {
  readonly kty: string
  readonly params: EcKeyImportParams | RsaHashedImportParams
  readonly privateMembers: ReadonlyArray<string>
  readonly publicMembers: ReadonlyArray<string>
  readonly signature: AlgorithmIdentifier | EcdsaParams
}

const KINDS: Readonly<Record<Algorithm, KeyKind>> = {
  ES256: {
    kty: "EC",
    params: { name: "ECDSA", namedCurve: "P-256" },
    privateMembers: ["d"],
    publicMembers: ["crv", "x", "y"],
    signature: { hash: "SHA-256", name: "ECDSA" },
  },
  RS256: {
    kty: "RSA",
    params: { hash: "SHA-256", name: "RSASSA-PKCS1-v1_5" },
    privateMembers: ["d", "p", "q", "dp", "dq", "qi"],
    publicMembers: ["n", "e"],
    signature: { name: "RSASSA-PKCS1-v1_5" },
  },
}

const isAlgorithm = (alg: unknown): alg is Algorithm => alg === "ES256" || alg === "RS256"

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null

/** The least RSA modulus RFC 7518 §3.3 allows, in bytes. */
const MIN_MODULUS = 256

const bytesIn = (member: unknown): number =>
  typeof member === "string"
    ? Try(() => fromBase64Url(member)).fold(
        () => 0,
        (bytes) => bytes.length,
      )
    : 0

/** Why `key` can't be used, named without showing any of it. */
const problemWith = (key: unknown, signs: boolean): Option<string> => {
  // Often parsed from a secret, so it may hold anything.
  if (!isRecord(key)) return Option("a key is not a JWK")
  if (typeof key.kid !== "string" || key.kid === "") return Option("a key has no kid")
  const named = `key ${JSON.stringify(key.kid)}`
  if (!isAlgorithm(key.alg)) return Option(`${named} needs an alg of ES256 or RS256`)
  const kind = KINDS[key.alg]
  if (key.kty !== kind.kty) return Option(`${named} has alg ${key.alg}, which needs kty ${kind.kty}`)
  if (key.use !== undefined && key.use !== "sig") return Option(`${named} has a use other than "sig"`)
  if (key.alg === "ES256" && (key.crv !== "P-256" || bytesIn(key.x) !== 32 || bytesIn(key.y) !== 32))
    return Option(`${named} is not a key on the curve P-256, which ES256 needs`)
  if (key.alg === "RS256" && (bytesIn(key.n) < MIN_MODULUS || bytesIn(key.e) === 0))
    return Option(`${named} is not an RSA key of 2048 bits or more`)
  if (signs && kind.privateMembers.some((member) => bytesIn(key[member]) === 0))
    return Option(`${named} signs tokens, so it must be a whole private key`)
  return Option.none()
}

/** @interop Refused when the server is created: the factory has no other way to report a bad config. */
const checkKeys = ({ published, signing }: AccessTokenKeys): void => {
  const others = List(published ?? [])
  others
    .foldLeft(problemWith(signing, true))((found, key) => found.orElse(() => problemWith(key, false)))
    .forEach((problem) => {
      throw new Error(`[somamcp/oauth] accessTokenKeys: ${problem}.`)
    })
  const kids = others.map((key) => key.kid).add(signing.kid)
  if (Set(kids).size !== kids.size)
    throw new Error("[somamcp/oauth] accessTokenKeys: two keys share a kid. Give each key its own.")
}

/** Built from the members that are public, not by removing the private ones, so nothing new can slip out. */
const publicPart = (key: AccessTokenKey): PublicJwk => {
  const { kty, publicMembers } = KINDS[key.alg]
  return {
    alg: key.alg,
    kid: key.kid,
    kty,
    use: "sig",
    ...Object.fromEntries(publicMembers.map((member) => [member, String(key[member])])),
  }
}

/**
 * The public keys of `keys`, exactly as the server's `/.well-known/jwks.json` gives them, without
 * starting a server: for a gateway that takes its keys in its own config. Throws on keys the server
 * would refuse.
 */
export const publicJwks = (keys: AccessTokenKeys): Jwks => {
  checkKeys(keys)
  return { keys: [keys.signing, ...(keys.published ?? [])].map(publicPart) }
}

export type KeySet = {
  readonly alg: Algorithm
  readonly jwks: Jwks
  readonly kid: string
  /** Why the signing key can't make a signature its published half accepts, if it can't. Asked once. */
  readonly problem: () => Promise<Option<string>>
  readonly sign: (input: string) => Promise<string>
  /** Whether the key named `kid` made `signature`, under that key's own algorithm: never the one a token names. */
  readonly verify: (kid: string, alg: unknown, input: string, signature: string) => Promise<boolean>
}

/** Throws on keys it can't use. Keys are imported on first use: workerd refuses crypto work at module scope. */
export const createKeySet = (keys: AccessTokenKeys): KeySet => {
  const jwks = publicJwks(keys)
  const { signing } = keys
  const kind = KINDS[signing.alg]

  const once = <A>(make: () => Promise<A>): (() => Promise<A>) => {
    const made = Ref(Option.none<Promise<A>>())
    return () =>
      made.get().getOrElse(() => {
        const key = make()
        made.set(Option(key))
        return key
      })
  }

  const signingKey = once(() => {
    const members = kind.privateMembers.map((member) => [member, String(signing[member])])
    const jwk: JsonWebKey = { kty: kind.kty, ...publicMembersOf(publicPart(signing)), ...Object.fromEntries(members) }
    return crypto.subtle.importKey("jwk", jwk, kind.params, false, ["sign"])
  })

  const verifiers = Map(
    jwks.keys.map((jwk): [string, { alg: Algorithm; key: () => Promise<CryptoKey> }] => {
      const alg = jwk.alg as Algorithm
      const bare: JsonWebKey = { kty: jwk.kty, ...publicMembersOf(jwk) }
      return [
        String(jwk.kid),
        { alg, key: once(() => crypto.subtle.importKey("jwk", bare, KINDS[alg].params, false, ["verify"])) },
      ]
    }),
  )

  const sign = async (input: string): Promise<string> =>
    toBase64Url(new Uint8Array(await crypto.subtle.sign(kind.signature, await signingKey(), utf8(input))))

  const verify: KeySet["verify"] = (kid, alg, input, signature) =>
    verifiers
      .get(kid)
      .filter((verifier) => verifier.alg === alg)
      .fold(
        () => Promise.resolve(false),
        async (verifier) =>
          Try(() => fromBase64Url(signature)).fold(
            () => Promise.resolve(false),
            async (bytes) =>
              crypto.subtle.verify(KINDS[verifier.alg].signature, await verifier.key(), bytes, utf8(input)),
          ),
      )

  // Its shape was checked when the server was created. Whether its parts belong together takes crypto,
  // which workerd allows only in a request.
  const problem = once(async () =>
    (await Try.fromPromise(sign("probe").then((made) => verify(signing.kid, signing.alg, "probe", made)))).fold(
      (error) => Option(`it can't be used (${error.name})`),
      (matches) => (matches ? Option.none<string>() : Option("its private and public parts don't match")),
    ),
  )

  return {
    alg: signing.alg,
    jwks,
    kid: signing.kid,
    problem,
    sign,
    verify,
  }
}

/** The members that make up the key itself, without `alg`, `kid` and `use`. */
const publicMembersOf = (jwk: PublicJwk): Record<string, string> =>
  Object.fromEntries(Object.entries(jwk).filter(([member]) => !["alg", "kid", "kty", "use"].includes(member)))
