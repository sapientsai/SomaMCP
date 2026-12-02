import {
  type AzureProviderConfig,
  type AzureSession,
  createAzureProvider as createAzure,
  createOAuthProxyProvider as createProxy,
  type OAuthAuthProvider,
} from "../../oauth/provider.js"
import type { OAuthProxyConfig } from "../../oauth/server.js"
import { nodePlatform } from "./server.js"

/**
 * An OAuth server in front of any upstream OAuth 2.0 provider. Unset keys are generated per
 * process and an unset store is kept in memory, each with a warning; stored values use
 * FastMCP's encrypted format, so a server moved off FastMCP keeps its users signed in.
 */
export const createOAuthProxyProvider = (config: OAuthProxyConfig): OAuthAuthProvider =>
  createProxy(config, nodePlatform)

/** Sign-in with Microsoft Entra ID (`login.microsoftonline.com/{tenant}/oauth2/v2.0`), with Node's defaults. */
export const createAzureProvider = (config: AzureProviderConfig): OAuthAuthProvider<AzureSession> =>
  createAzure(config, nodePlatform)
