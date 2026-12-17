// The rule both kinds of server hold `baseUrl` to: an OAuth server, and an MCP server that trusts one.
import { Try } from "functype"

/**
 * Whether `baseUrl` is an origin. Its routes mount at the server's root, so a path would put the
 * metadata and endpoints it advertises where nothing answers.
 */
const isOrigin = (baseUrl: string): boolean =>
  Try(() => new URL(baseUrl))
    .toOption()
    .exists((url) => url.pathname === "/" && url.search === "" && url.hash === "")

/**
 * @interop Refused when the server is created: the factory has no other way to report a bad
 * config. The string itself is kept as given, because live tokens carry it as their issuer.
 */
export const checkBaseUrl = (baseUrl: string): void => {
  if (!isOrigin(baseUrl))
    throw new Error(
      `[somamcp/oauth] baseUrl must be an origin such as https://mcp.example.com, with no path, query or fragment; got "${baseUrl}". Serve the server at the root of its own host.`,
    )
}
