// The OAuth server with Node's defaults: generated keys, a memory store of its own, FastMCP's
// encrypted format, and a cleanup timer.
import { Option } from "functype"

import { randomHex } from "../../oauth/secrets.js"
import { createAuthorizationServer as createCore, type OAuthProxyConfig, type Platform } from "../../oauth/server.js"
import { background } from "./background.js"
import { createEncryptedStore } from "./stores/encrypted.js"
import { createMemoryStore } from "./stores/memory.js"

export const nodePlatform: Platform = {
  background: Option(background),
  defaults: Option({ key: () => randomHex(), store: () => createMemoryStore() }),
  encrypt: createEncryptedStore,
}

export const createAuthorizationServer = (config: OAuthProxyConfig) => createCore(config, nodePlatform)
