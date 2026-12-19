// Why an OAuth request failed, as a tagged union. Code inside the authorization server
// returns these as the Left of an Either. They become the wire error codes that RFC 6749
// (§4.1.2.1, §5.2) and RFC 7591 (§3.2.2) define only where a response leaves the server: in
// http.ts, and on the redirects back to a client in authorization.ts. Those codes are what
// clients act on: `invalid_grant` on a refresh, for example, makes a client sign in again.
import { Option } from "functype"

export type OAuthError =
  /** The request is missing a parameter, repeats one, or has one the server cannot accept. */
  | { readonly _tag: "InvalidRequest"; readonly reason: string }
  /** The `client_id` is not one this server issued. */
  | { readonly _tag: "UnknownClient"; readonly clientId: string }
  /** The `client_id` is a URL, and the server won't take it, or the document there, for a client. */
  | { readonly _tag: "ClientDocumentRefused"; readonly reason: string }
  /** The document at the `client_id` couldn't be fetched just now, and there is no earlier copy. */
  | { readonly _tag: "ClientDocumentUnavailable" }
  /** The client proved who it is in a way it can't, such as with a secret when its document says `none`. */
  | { readonly _tag: "ClientNotAuthenticated"; readonly reason: string }
  /** `accessTokenClaims` gives the user an identity assertion names no access. Shown to the admin who tests it. */
  | { readonly _tag: "AccessDenied"; readonly reason: string }
  /** A signed assertion couldn't be checked: its signer's keys, or the store, can't be reached. Says nothing about it. */
  | { readonly _tag: "AssertionUnchecked" }
  /** A code, refresh token or PKCE verifier that is invalid, expired, spent, or someone else's. */
  | { readonly _tag: "InvalidGrant"; readonly reason: string }
  /** The `resource` (RFC 8707) is missing, repeated, not on the server's list, or not what the sign-in is for. */
  | { readonly _tag: "InvalidTarget"; readonly reason: string }
  | { readonly _tag: "UnsupportedGrantType"; readonly grantType: string }
  | { readonly _tag: "UnsupportedResponseType"; readonly responseType: string }
  /** Dynamic client registration: a redirect URI the allow-list refuses. */
  | { readonly _tag: "RedirectUriNotAllowed"; readonly uri: string }
  /** Dynamic client registration: metadata that is missing or malformed. */
  | { readonly _tag: "InvalidClientMetadata"; readonly reason: string }
  /** The upstream provider answered with an OAuth error of its own, relayed as it came. */
  | { readonly _tag: "ProviderRejected"; readonly code: string; readonly description: Option<string> }
  /** The upstream provider could not be reached, timed out, or answered with something unusable. */
  | { readonly _tag: "ProviderUnavailable"; readonly reason: string }
  /** On a refresh, `acceptSignIn` now refuses the account. The session ends; the client must sign in again. */
  | { readonly _tag: "SignInRefused"; readonly reason: string }
  /** A refresh with this token hasn't finished. Never invalid_grant: its answer is on the way, or the token comes back. */
  | { readonly _tag: "RefreshInFlight" }
  /** `acceptSignIn` itself failed, which says nothing about the account. Nothing is issued; a refresh can be retried. */
  | { readonly _tag: "SignInUnchecked" }
  /** `afterSignIn` failed, so the sign-in ended with no code; or the server's signing key doesn't work. */
  | { readonly _tag: "StepFailed" }

export const OAuthError = {
  accessDenied: (reason: string): OAuthError => ({ _tag: "AccessDenied", reason }),
  assertionUnchecked: (): OAuthError => ({ _tag: "AssertionUnchecked" }),
  clientDocumentRefused: (reason: string): OAuthError => ({ _tag: "ClientDocumentRefused", reason }),
  clientDocumentUnavailable: (): OAuthError => ({ _tag: "ClientDocumentUnavailable" }),
  clientNotAuthenticated: (reason: string): OAuthError => ({ _tag: "ClientNotAuthenticated", reason }),
  invalidGrant: (reason: string): OAuthError => ({ _tag: "InvalidGrant", reason }),
  invalidMetadata: (reason: string): OAuthError => ({ _tag: "InvalidClientMetadata", reason }),
  invalidRequest: (reason: string): OAuthError => ({ _tag: "InvalidRequest", reason }),
  invalidTarget: (reason: string): OAuthError => ({ _tag: "InvalidTarget", reason }),
  providerRejected: (code: string, description: Option<string>): OAuthError => ({
    _tag: "ProviderRejected",
    code,
    description,
  }),
  providerUnavailable: (reason: string): OAuthError => ({ _tag: "ProviderUnavailable", reason }),
  redirectUriNotAllowed: (uri: string): OAuthError => ({ _tag: "RedirectUriNotAllowed", uri }),
  refreshInFlight: (): OAuthError => ({ _tag: "RefreshInFlight" }),
  signInRefused: (reason: string): OAuthError => ({ _tag: "SignInRefused", reason }),
  signInUnchecked: (): OAuthError => ({ _tag: "SignInUnchecked" }),
  stepFailed: (): OAuthError => ({ _tag: "StepFailed" }),
  unknownClient: (clientId: string): OAuthError => ({ _tag: "UnknownClient", clientId }),
  unsupportedGrantType: (grantType: string): OAuthError => ({ _tag: "UnsupportedGrantType", grantType }),
  unsupportedResponseType: (responseType: string): OAuthError => ({
    _tag: "UnsupportedResponseType",
    responseType,
  }),
}

/** An OAuth error as it goes on the wire: the RFC error code, a description, and the HTTP status. */
export type WireError = { readonly code: string; readonly description: Option<string>; readonly status: number }

const wire = (code: string, description: string, status = 400): WireError => ({
  code,
  description: Option(description),
  status,
})

export const toWireError = (error: OAuthError): WireError => {
  switch (error._tag) {
    case "InvalidRequest":
      return wire("invalid_request", error.reason)
    case "UnknownClient":
      return wire(
        "invalid_client",
        "This client is not registered with the server, or its registration lapsed. Remove the server from your MCP client and add it again.",
      )
    case "ClientDocumentRefused":
    case "ClientNotAuthenticated":
      return wire("invalid_client", error.reason)
    case "ClientDocumentUnavailable":
      return wire("server_error", "The server could not fetch the client's document. Try again.", 503)
    case "AccessDenied":
      return wire("access_denied", error.reason)
    case "AssertionUnchecked":
      return wire("server_error", "The server could not check this request just now. Try again.", 503)
    case "InvalidGrant":
      return wire("invalid_grant", error.reason)
    case "InvalidTarget":
      return wire("invalid_target", error.reason)
    case "UnsupportedGrantType":
      return wire("unsupported_grant_type", `The grant type "${error.grantType}" is not supported.`)
    case "UnsupportedResponseType":
      return wire("unsupported_response_type", `The response type "${error.responseType}" is not supported.`)
    case "RedirectUriNotAllowed":
      return wire("invalid_redirect_uri", `The redirect URI ${error.uri} is not allowed.`)
    case "InvalidClientMetadata":
      return wire("invalid_client_metadata", error.reason)
    case "ProviderRejected":
      return { code: error.code, description: error.description, status: 400 }
    // A failure on the provider's side is not the client's fault, so it is a 502.
    case "ProviderUnavailable":
      return wire("server_error", error.reason, 502)
    // invalid_grant is what makes a client drop its refresh token and sign in again.
    case "SignInRefused":
      return wire("invalid_grant", error.reason)
    // Never invalid_grant: the session is kept, and a client that drops its token would lose it.
    case "SignInUnchecked":
      return wire("server_error", "The server could not check this account. Try again.", 503)
    case "RefreshInFlight":
      return wire("server_error", "A refresh with this token is still running. Try again in a moment.", 503)
    case "StepFailed":
      return wire("server_error", "The server could not finish this sign-in. Try again.", 503)
  }
}

/** The JSON body of an OAuth error response. */
export const wireErrorBody = (error: WireError): { error: string; error_description?: string } => ({
  error: error.code,
  ...error.description.fold(
    () => ({}),
    (description) => ({ error_description: description }),
  ),
})
