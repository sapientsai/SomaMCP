// somamcp/oauth: the OAuth server on web standards only, for Cloudflare Workers and other
// WinterTC runtimes. It can't generate keys or keep a store of its own there, so `store`,
// `jwtSigningKey` and `encryptionKey` are required. Stored values use the `s1` format
// (stores/keyed.ts), not FastMCP's: a Worker has no FastMCP data to read.
import { List, None, Option } from "functype"

import {
  type AzureProviderConfig as NodeAzureProviderConfig,
  type AzureSession,
  createAzureProvider as createAzure,
  createOAuthProxyProvider as createProxy,
  type OAuthAuthProvider,
} from "./provider.js"
import type { OAuthProxyConfig as NodeOAuthProxyConfig, Platform } from "./server.js"
import { createKeyedStore, MIN_KEY_LENGTH } from "./stores/keyed.js"
import type { AtomicTokenStore } from "./stores/types.js"

type Required = {
  /**
   * Encrypts the store's contents, or `false` to store them unencrypted. A random key of at
   * least 32 characters, such as `openssl rand -base64 32`: it is derived with HKDF, which
   * doesn't stretch a weak one.
   */
  encryptionKey: string | false
  /** Signs issued tokens. A random key of at least 32 characters. */
  jwtSigningKey: string
}

/** `somamcp/node`'s config, with `store`, `jwtSigningKey` and `encryptionKey` required. */
export type OAuthProxyConfig = Omit<NodeOAuthProxyConfig, "encryptionKey" | "jwtSigningKey" | "store"> &
  Required & { store: AtomicTokenStore }

/** `somamcp/node`'s Azure config, with `tokenStorage`, `jwtSigningKey` and `encryptionKey` required. */
export type AzureProviderConfig = Omit<NodeAzureProviderConfig, "encryptionKey" | "jwtSigningKey" | "tokenStorage"> &
  Required & { tokenStorage: AtomicTokenStore }

const portablePlatform: Platform = {
  background: None(),
  defaults: None(),
  encrypt: createKeyedStore,
}

/**
 * @interop Refused when the provider is created: the factory has no other way to report a bad
 * config, and a short key would be accepted silently otherwise.
 */
const checkConfig = (config: Required, store: unknown, storeName: string): void => {
  const storeProblems = Option(store).fold(
    () => [`${storeName} is required`],
    (given) =>
      typeof (given as { take?: unknown }).take === "function"
        ? []
        : [`${storeName} must implement take, as one atomic operation`],
  )
  const keyProblems = List.of<string>(
    ...(typeof config.jwtSigningKey === "string" && config.jwtSigningKey.length >= MIN_KEY_LENGTH
      ? []
      : [`jwtSigningKey must be at least ${MIN_KEY_LENGTH} characters`]),
    ...(config.encryptionKey === false ||
    (typeof config.encryptionKey === "string" && config.encryptionKey.length >= MIN_KEY_LENGTH)
      ? []
      : [`encryptionKey must be at least ${MIN_KEY_LENGTH} characters, or false`]),
  ).toArray()
  const hint = keyProblems.length > 0 ? " Generate a key with `openssl rand -base64 32` and keep it in a secret." : ""
  const problems = storeProblems.concat(keyProblems)
  if (problems.length > 0) throw new Error(`[somamcp/oauth] ${problems.join("; ")}.${hint}`)
}

/** An OAuth server in front of any upstream OAuth 2.0 provider. */
export const createOAuthProxyProvider = (config: OAuthProxyConfig): OAuthAuthProvider => {
  checkConfig(config, config.store, "store")
  return createProxy(config, portablePlatform)
}

/** Sign-in with Microsoft Entra ID (`login.microsoftonline.com/{tenant}/oauth2/v2.0`). */
export const createAzureProvider = (config: AzureProviderConfig): OAuthAuthProvider<AzureSession> => {
  checkConfig(config, config.tokenStorage, "tokenStorage")
  return createAzure(config, portablePlatform)
}

export type { AcceptSignIn, SignInContext } from "./acceptance.js"
export type { AccessTokenAnswer, AccessTokenClaims, AccessTokenContext, AccessTokenUser } from "./accessClaims.js"
export type { ClaimsPolicy } from "./claims.js"
export type { ClientIdDocuments } from "./clientDocuments.js"
export type { OAuthError } from "./errors.js"
export type { IdentityAssertions, TrustedIssuer } from "./identityAssertions.js"
export type { AccessTokenKey, AccessTokenKeys, Jwks, PublicJwk } from "./keys.js"
export { publicJwks } from "./keys.js"
export type { AzureSession, OAuthAuthProvider, OAuthSession } from "./provider.js"
export type { UpstreamTokens } from "./records.js"
export type { ResourceServerConfig } from "./resourceServer.js"
export { createResourceServerProvider } from "./resourceServer.js"
export type { Lifetimes } from "./server.js"
export type { AfterSignIn, SignInStep } from "./steps.js"
export { createMemoryStore } from "./stores/memory.js"
/** What `somamcp/oauth` keeps its records in: `take` is required, and must be atomic. */
export type { AtomicTokenStore, AtomicTokenStore as TokenStore } from "./stores/types.js"
export type { UpstreamConfig } from "./upstream.js"
