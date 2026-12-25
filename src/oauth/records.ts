// What the authorization server keeps in its store, and under which keys.
//
// This is a compatibility contract. The keys and record shapes match what FastMCP 4.22.10
// stores, so a store it wrote reads here and the reverse, and a server moved off FastMCP
// keeps every user signed in. test/node/oauth-compat.test.ts and
// test/fixtures/fastmcp-4.22.10-oauth/xcheck.mjs hold it in place: change a field name or a
// prefix here and they fail. `widen-declined:`, `revoked:`, `refreshed:`, `paused:`,
// `client-document:`, `remote:` and `used-assertion:` are somamcp's own; FastMCP never wrote any of them.

import { Option, Try } from "functype"
import { z } from "zod"

import { sha256, toHex } from "../utils/bytes.js"
import type { TokenStore } from "./stores/types.js"

const KEY = {
  client: "client:",
  clientDocument: "client-document:",
  clientDocumentGone: "client-document-gone:",
  code: "code:",
  grant: "mapping:",
  paused: "paused:",
  pending: "transaction:",
  refreshed: "refreshed:",
  refreshing: "refreshing:",
  remote: "remote:",
  remoteFailed: "remote-failed:",
  remoteGone: "remote-gone:",
  revoked: "revoked:",
  upstream: "upstream:",
  usedAssertion: "used-assertion:",
  widenDeclined: "widen-declined:",
} as const

/** A `Date` in memory; on disk, the ISO string `JSON.stringify` made of it. */
const date = z.coerce.date()

const clientSchema = z.object({
  callbackUrl: z.string(),
  clientId: z.string(),
  clientSecret: z.string().optional(),
  /** Only on clients FastMCP resolved from a metadata document; such a record lapses. */
  expiresAt: date.optional(),
  metadata: z
    .object({
      client_name: z.string().optional(),
      client_uri: z.string().optional(),
      contacts: z.array(z.string()).optional(),
      jwks: z.record(z.string(), z.unknown()).optional(),
      jwks_uri: z.string().optional(),
      logo_uri: z.string().optional(),
      policy_uri: z.string().optional(),
      scope: z.string().optional(),
      software_id: z.string().optional(),
      software_version: z.string().optional(),
      tos_uri: z.string().optional(),
    })
    .optional(),
  redirectUris: z.array(z.string()),
  registeredAt: date,
  source: z.literal("cimd").optional(),
})

/**
 * What a client ID metadata document said, when it was last fetched and passed its checks. FastMCP kept
 * such a client under `client:`, with `source: "cimd"`; those are read only while `clientIdDocuments` is
 * unset, and fetched anew once it is set.
 */
const clientDocumentSchema = z.object({
  /** When the fetch that gave it began. 2.20.0 didn't say. */
  askedAt: date.optional(),
  document: z.object({
    authMethods: z.array(z.string()),
    clientId: z.string(),
    clientName: z.string().optional(),
    clientUri: z.string().optional(),
    grantTypes: z.array(z.string()),
    jwks: z.object({ keys: z.array(z.record(z.string(), z.unknown())) }).optional(),
    jwksUri: z.string().optional(),
    redirectUris: z.array(z.string()),
  }),
  /** When to fetch it again. */
  freshUntil: date,
  /** When to stop falling back on it. */
  keepUntil: date,
})

/** A moment noted about a URL, apart from what it answered, so a failure never writes over that. */
const momentSchema = z.object({ at: date, url: z.string() })

/** What a URL last answered (remoteCache.ts). 2.20.0 also saved one with no `body`, for a try that failed. */
const remoteSchema = z.object({
  askedAt: date,
  body: z.unknown().optional(),
  freshUntil: date,
  keepUntil: date,
  url: z.string(),
})

const upstreamTokensSchema = z.object({
  accessToken: z.string(),
  expiresIn: z.number(),
  idToken: z.string().optional(),
  issuedAt: date,
  refreshExpiresIn: z.number().optional(),
  refreshToken: z.string().optional(),
  scope: z.array(z.string()),
  tokenType: z.string(),
})

/** An authorization request between `/oauth/authorize` and the upstream callback. */
const pendingSchema = z.object({
  /** The secret in the cookie of the browser that started it, when the server has `afterSignIn`. FastMCP never wrote one. */
  browser: z.string().optional(),
  clientCallbackUrl: z.string(),
  clientCodeChallenge: z.string(),
  clientCodeChallengeMethod: z.string(),
  clientId: z.string(),
  consentGiven: z.boolean().optional(),
  createdAt: date,
  expiresAt: date,
  id: z.string(),
  metadata: z.record(z.string(), z.unknown()).optional(),
  /** The PKCE pair the server itself uses with the upstream provider. */
  proxyCodeChallenge: z.string(),
  proxyCodeVerifier: z.string(),
  /** The `aud` the sign-in is for, when the server has `resources`. FastMCP never wrote one. */
  resource: z.string().optional(),
  scope: z.array(z.string()),
  state: z.string(),
})

const codeSchema = z.object({
  clientId: z.string(),
  code: z.string(),
  codeChallenge: z.string(),
  codeChallengeMethod: z.string(),
  createdAt: date,
  expiresAt: date,
  /** Copied from the pending authorization. */
  resource: z.string().optional(),
  transactionId: z.string(),
  upstreamTokens: upstreamTokensSchema,
  used: z.boolean().optional(),
})

/** A sign-in waiting on `afterSignIn`: the request, and the provider's tokens for who signed in. */
const pausedSchema = z.object({ request: pendingSchema, tokens: upstreamTokensSchema })

/** The marker under a redeemed code's key, so `redeem` can tell a replay from a typo. */
const spentSchema = z.object({ expiresAt: date, used: z.literal(true) })

/** What a refresh answered, kept briefly under the refresh token it used up. */
const refreshedSchema = z.object({
  clientId: z.string(),
  response: z.object({
    access_token: z.string(),
    expires_in: z.number(),
    refresh_token: z.string().optional(),
    scope: z.string(),
    token_type: z.literal("Bearer"),
  }),
})

const refreshingSchema = z.object({ clientId: z.string(), state: z.enum(["running", "done"]) })

type RefreshState = z.infer<typeof refreshingSchema>

export type RefreshAnswer = z.infer<typeof refreshedSchema>

/** Ties one of the server's JWTs, by its `jti`, to the upstream tokens it stands for. */
const grantSchema = z.object({
  clientId: z.string(),
  createdAt: date,
  expiresAt: date,
  jti: z.string(),
  scope: z.array(z.string()),
  upstreamTokenKey: z.string(),
})

export type ClientDocument = z.infer<typeof clientDocumentSchema>["document"]
export type RemoteRecord = {
  /** When the fetch that gave it began. */
  readonly askedAt: Date
  readonly body?: unknown
  readonly freshUntil: Date
  readonly keepUntil: Date
  readonly url: string
}
type KeptDocument = z.infer<typeof clientDocumentSchema>
export type RegisteredClient = z.infer<typeof clientSchema>
export type UpstreamTokens = z.infer<typeof upstreamTokensSchema>
export type PendingAuthorization = z.infer<typeof pendingSchema>
export type PausedSignIn = z.infer<typeof pausedSchema>
export type AuthorizationCode = z.infer<typeof codeSchema>
export type TokenGrant = z.infer<typeof grantSchema>

export type Redemption =
  | { readonly _tag: "Active"; readonly code: AuthorizationCode }
  | { readonly _tag: "Spent"; readonly expiresAt: Date }

const decode = <S extends z.ZodType>(schema: S, value: unknown): Option<z.infer<S>> => {
  const parsed = schema.safeParse(value)
  return parsed.success ? Option(parsed.data as z.infer<S>) : Option.none()
}

const lapsed = (at: Date): boolean => at.getTime() < Date.now()

/**
 * Whether what is kept came from a fetch that began after `askedAt`, so what that one brought mustn't replace it.
 * Only while it is fresh: an instance whose clock runs ahead mustn't hold off the others' answers for longer.
 */
const isNewer = (kept: { askedAt?: Date; freshUntil: Date }, askedAt: Date): boolean =>
  Option(kept.askedAt).exists((at) => at > askedAt) && !lapsed(kept.freshUntil)

/** Whole seconds until `at`, and at least one, for a store's `ttl`. */
export const secondsUntil = (at: Date): number => Math.max(Math.ceil((at.getTime() - Date.now()) / 1000), 1)

export type Records = ReturnType<typeof createRecords>

export const createRecords = (store: TokenStore) => {
  /** Read and delete, atomically when the store can. */
  const take = async (key: string): Promise<unknown> => {
    if (store.take) return store.take(key)
    const value = await store.get(key)
    await store.delete(key)
    return value
  }

  /**
   * Saves `value` unless the key is taken, and says whether it did. Atomically when the store can: the disk store's
   * `add` rejects on a disk with no hard links. Never for `usedAssertions`, which must refuse without an atomic one.
   */
  const saveIfAbsent = async (key: string, value: unknown, ttl: number): Promise<boolean> => {
    const added = await Try.fromPromise(Promise.resolve().then(() => store.add?.(key, value, ttl)))
    const answer = added.toOption().flatMap((done) => Option(done))
    if (answer.isSome()) return answer.contains(true)
    if (Option(await store.get(key)).isSome()) return false
    await store.save(key, value, ttl)
    return true
  }

  // No cache in front: a client lasts as long as the store keeps it, and every instance sees the same.
  const clients = {
    find: async (clientId: string): Promise<Option<RegisteredClient>> => {
      // The id is compared because the disk store writes `https://x` and `https_//x` to one file.
      const stored = decode(clientSchema, await store.get(`${KEY.client}${clientId}`)).filter(
        (client) => client.clientId === clientId,
      )
      // Only clients FastMCP fetched from a metadata document have an expiresAt; this server never writes one.
      if (stored.exists((client) => client.expiresAt !== undefined && lapsed(client.expiresAt))) {
        await store.delete(`${KEY.client}${clientId}`)
        return Option.none()
      }
      return stored
    },
    /** Kept for `ttl` seconds from now; saving it again starts the time over. */
    save: (client: RegisteredClient, ttl: number): Promise<void> =>
      store.save(`${KEY.client}${client.clientId}`, client, ttl),
  }

  // Hashed, because the disk store maps every unusual character to `_`: two URLs could share a file.
  const remoteKey = async (url: string, prefix: string = KEY.remote): Promise<string> =>
    `${prefix}${toHex(await sha256(url))}`

  const moments = (prefix: string) => ({
    find: async (url: string): Promise<Option<Date>> =>
      decode(momentSchema, await store.get(await remoteKey(url, prefix)))
        .filter((record) => record.url === url)
        .map((record) => record.at),
    save: async (url: string, at: Date, seconds: number): Promise<void> =>
      store.save(await remoteKey(url, prefix), { at, url }, seconds),
  })

  const documentGone = moments(KEY.clientDocumentGone)
  const remoteGone = moments(KEY.remoteGone)

  /** Whether a fetch that began after `askedAt` was told that what `url` answers no longer holds. */
  const isWithdrawn = async (gone: ReturnType<typeof moments>, url: string, askedAt: Date): Promise<boolean> =>
    (await gone.find(url)).exists((at) => at > askedAt)

  // Hashed, for the same reason as remoteKey.
  const documentKey = async (clientId: string): Promise<string> =>
    `${KEY.clientDocument}${toHex(await sha256(clientId))}`

  const findDocument = async (clientId: string): Promise<Option<KeptDocument>> =>
    decode(clientDocumentSchema, await store.get(await documentKey(clientId))).filter(
      (kept) => kept.document.clientId === clientId && !lapsed(kept.keepUntil),
    )

  const hasNewerDocument = async (clientId: string, askedAt: Date): Promise<boolean> =>
    (await findDocument(clientId)).exists((kept) => isNewer(kept, askedAt))

  const clientDocuments = {
    /**
     * Forgets the document, unless it came from a fetch that began after `askedAt`. Remembered for `seconds`, so
     * that a fetch that began before can't bring it back.
     */
    drop: async (clientId: string, askedAt: Date, seconds: number): Promise<void> => {
      await documentGone.save(clientId, askedAt, seconds)
      if (!(await hasNewerDocument(clientId, askedAt))) await store.delete(await documentKey(clientId))
    },
    find: findDocument,
    /** Puts off the next fetch by `seconds`, without keeping the document any longer. */
    postpone: async (clientId: string, seconds: number): Promise<void> =>
      (await findDocument(clientId)).foldAsync(
        () => Promise.resolve(),
        async (kept) =>
          store.save(
            await documentKey(clientId),
            { ...kept, freshUntil: new Date(Date.now() + seconds * 1000) },
            secondsUntil(kept.keepUntil),
          ),
      ),
    /** Fresh for `fresh` seconds, and kept for `keep`, unless one from a fetch that began after `askedAt` is there. */
    save: async (
      document: ClientDocument,
      { askedAt, fresh, keep }: { askedAt: Date; fresh: number; keep: number },
    ): Promise<void> => {
      if (await hasNewerDocument(document.clientId, askedAt)) return
      if (await isWithdrawn(documentGone, document.clientId, askedAt)) return
      const now = Date.now()
      const kept: KeptDocument = {
        askedAt,
        document,
        freshUntil: new Date(now + fresh * 1000),
        keepUntil: new Date(now + keep * 1000),
      }
      return store.save(await documentKey(document.clientId), kept, keep)
    },
  }

  const remote = {
    find: async (url: string): Promise<Option<RemoteRecord>> =>
      decode(remoteSchema, await store.get(await remoteKey(url))).filter(
        (record) => record.url === url && !lapsed(record.keepUntil),
      ),
    /** Unless an answer from a fetch that began later is there. */
    save: async (record: RemoteRecord): Promise<void> => {
      if ((await remote.find(record.url)).exists((kept) => isNewer(kept, record.askedAt))) return
      if (await isWithdrawn(remoteGone, record.url, record.askedAt)) return
      await store.save(await remoteKey(record.url), record, secondsUntil(record.keepUntil))
    },
  }

  type AssertionId = { jti: string; kind: "client" | "identity"; signer: string }

  const usedAssertionKey = async ({ jti, kind, signer }: AssertionId): Promise<string> =>
    `${KEY.usedAssertion}${toHex(await sha256(JSON.stringify([kind, signer, jti])))}`

  const usedAssertions = {
    /**
     * Records an assertion as used until `until`, and says whether it is the first use. `kind` and `signer`
     * keep one signer from using up another's `jti`. Rejects when the store can't say.
     */
    claim: async (id: AssertionId, until: Date): Promise<boolean> => {
      const key = await usedAssertionKey(id)
      return Option(store.add).foldAsync(
        () => Promise.reject(new Error("the store has no add")),
        async () => (await store.add?.(key, true, secondsUntil(until))) === true,
      )
    },
    /** Makes an assertion good again. Only for the caller whose `claim` was the first use, and that issued nothing. */
    release: async (id: AssertionId): Promise<void> => store.delete(await usedAssertionKey(id)),
  }

  const pending = {
    delete: (id: string): Promise<void> => store.delete(`${KEY.pending}${id}`),
    /** For the consent step, which updates the request rather than ending it. */
    find: async (id: string): Promise<Option<PendingAuthorization>> =>
      decode(pendingSchema, await store.get(`${KEY.pending}${id}`)).filter((p) => !lapsed(p.expiresAt)),
    save: (request: PendingAuthorization): Promise<void> =>
      store.save(`${KEY.pending}${request.id}`, request, secondsUntil(request.expiresAt)),
    /** For the callback: the request ends here, and a replayed callback finds nothing. */
    take: async (id: string): Promise<Option<PendingAuthorization>> =>
      decode(pendingSchema, await take(`${KEY.pending}${id}`)).filter((p) => !lapsed(p.expiresAt)),
  }

  /** Lapses when its request would have: a step gets what is left of the sign-in's time, however often it pauses. */
  const paused = {
    find: async (id: string): Promise<Option<PausedSignIn>> =>
      decode(pausedSchema, await store.get(`${KEY.paused}${id}`)).filter((p) => !lapsed(p.request.expiresAt)),
    save: (signIn: PausedSignIn): Promise<void> =>
      store.save(`${KEY.paused}${signIn.request.id}`, signIn, secondsUntil(signIn.request.expiresAt)),
    /** For resuming: one caller goes on, and a repeat finds nothing. */
    take: async (id: string): Promise<Option<PausedSignIn>> =>
      decode(pausedSchema, await take(`${KEY.paused}${id}`)).filter((p) => !lapsed(p.request.expiresAt)),
  }

  /** A code, or the marker a redeemed one leaves, if it hasn't lapsed. */
  const redemptionOf = (stored: unknown): Option<Redemption> => {
    const spent = decode(spentSchema, stored)
    if (spent.isSome())
      return spent
        .filter((s) => !lapsed(s.expiresAt))
        .map((s): Redemption => ({ _tag: "Spent", expiresAt: s.expiresAt }))
    return decode(codeSchema, stored)
      .filter((c) => !lapsed(c.expiresAt))
      .map((c): Redemption => ({ _tag: "Active", code: c }))
  }

  const codes = {
    /** What a code holds, leaving it in place, so a request that fails its checks spends nothing. */
    peek: async (code: string): Promise<Option<Redemption>> => redemptionOf(await store.get(`${KEY.code}${code}`)),
    /**
     * Removes the code and returns what it held. Removal goes through `take`, so concurrent
     * redemptions resolve to one winner; the caller then writes the spent marker in its place.
     */
    redeem: async (code: string): Promise<Option<Redemption>> => redemptionOf(await take(`${KEY.code}${code}`)),
    save: (code: AuthorizationCode): Promise<void> =>
      store.save(`${KEY.code}${code.code}`, code, secondsUntil(code.expiresAt)),
    /** Puts back a marker that `redeem` took, unless the code itself is back: its redemption failed. */
    respend: async (code: string, expiresAt: Date): Promise<void> => {
      await saveIfAbsent(`${KEY.code}${code}`, { expiresAt, used: true }, secondsUntil(expiresAt))
    },
    /** The tombstone carries no tokens, and lapses when the code would have. */
    spend: (code: string, expiresAt: Date): Promise<void> =>
      store.save(`${KEY.code}${code}`, { expiresAt, used: true }, secondsUntil(expiresAt)),
  }

  const grants = {
    find: async (jti: string): Promise<Option<TokenGrant>> =>
      decode(grantSchema, await store.get(`${KEY.grant}${jti}`)),
    save: (grant: TokenGrant, ttl: number): Promise<void> => store.save(`${KEY.grant}${grant.jti}`, grant, ttl),
    take: async (jti: string): Promise<Option<TokenGrant>> => decode(grantSchema, await take(`${KEY.grant}${jti}`)),
  }

  /** A refresh's answer, under the `jti` of the refresh token it used up, so a client that missed it can ask again. */
  const refreshed = {
    find: async (jti: string): Promise<Option<RefreshAnswer>> =>
      decode(refreshedSchema, await store.get(`${KEY.refreshed}${jti}`)),
    // async, so a store that throws instead of rejecting still reaches the caller's catch.
    save: async (jti: string, answer: RefreshAnswer, ttl: number): Promise<void> =>
      store.save(`${KEY.refreshed}${jti}`, answer, ttl),
  }

  /**
   * How a refresh with a refresh token stands, under the token's `jti`. It says something only while the token's
   * grant is gone: `running` then means that a refresh has it, or just put it back, and `done` that it is spent.
   */
  const refreshing = {
    end: (jti: string, clientId: string, ttl: number): Promise<void> =>
      store.save(`${KEY.refreshing}${jti}`, { clientId, state: "done" }, ttl),
    find: async (jti: string): Promise<Option<RefreshState>> =>
      decode(refreshingSchema, await store.get(`${KEY.refreshing}${jti}`)),
    /** Says it is running, unless something is said already (a late request mustn't undo a `done`), and whether it did. */
    propose: async (jti: string, clientId: string, ttl: number): Promise<boolean> => {
      const key = `${KEY.refreshing}${jti}`
      const running: RefreshState = { clientId, state: "running" }
      if (await saveIfAbsent(key, running, ttl)) return true
      // The disk store's `add` is also refused by an entry that has lapsed and isn't swept yet.
      if ((await refreshing.find(jti)).isSome()) return false
      await store.save(key, running, ttl)
      return true
    },
    /** Says so whatever was said, and for the whole `ttl`: for the one that has the grant. */
    start: (jti: string, clientId: string, ttl: number): Promise<void> =>
      store.save(`${KEY.refreshing}${jti}`, { clientId, state: "running" }, ttl),
  }

  const upstream = {
    find: async (key: string): Promise<Option<UpstreamTokens>> =>
      decode(upstreamTokensSchema, await store.get(`${KEY.upstream}${key}`)),
    save: (key: string, tokens: UpstreamTokens, ttl: number): Promise<void> =>
      store.save(`${KEY.upstream}${key}`, tokens, ttl),
  }

  /** The scope list a provider last refused to widen a sign-in to, under that sign-in's upstream key. */
  const declinedWidenings = {
    find: async (key: string): Promise<Option<string>> =>
      decode(z.string(), await store.get(`${KEY.widenDeclined}${key}`)),
    // async, so a store that throws instead of rejecting still reaches the caller's catch.
    save: async (key: string, scope: string, ttl: number): Promise<void> =>
      store.save(`${KEY.widenDeclined}${key}`, scope, ttl),
  }

  // Hashed, because a subject is free text and the disk store maps every unusual character to
  // `_`: `auth0|1` and `auth0_1` would share a file, and revoking one would revoke the other.
  const revokedKey = async (subject: string): Promise<string> => `${KEY.revoked}${toHex(await sha256(subject))}`

  /** The moment a user's earlier sign-ins were revoked. Kept with no expiry, so no older token outlives it. */
  const revocations = {
    find: async (subject: string): Promise<Option<Date>> => decode(date, await store.get(await revokedKey(subject))),
    save: async (subject: string, at: Date): Promise<void> => store.save(await revokedKey(subject), at.toISOString()),
  }

  return {
    clientDocuments,
    clients,
    codes,
    declinedWidenings,
    grants,
    paused,
    pending,
    refreshed,
    refreshing,
    remote,
    /** When a fetch of a URL last failed. */
    remoteFailed: moments(KEY.remoteFailed),
    /** When the last fetch began that said a URL's answer no longer holds. */
    remoteGone,
    revocations,
    upstream,
    usedAssertions,
  }
}
