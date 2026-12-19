// The browser half of the flow (RFC 6749 §4.1): the client sends the user to
// /oauth/authorize, the user approves on the consent page, signs in with the provider, and
// comes back through /oauth/callback with a code for the client.
//
// Errors follow one rule. Until the client and its redirect URI are verified, an error is
// shown to the user, because redirecting to an unverified URI is an open redirect. Once they
// are, the error goes back to the client on its redirect URI (RFC 6749 §4.1.2.1), so the
// app can tell the user what happened.
import type { Either } from "functype"
import { Left, Option, Right, Try } from "functype"

import type { SignInCheck } from "./acceptance.js"
import { idTokenClaims } from "./claims.js"
import type { ClientRegistry } from "./clients.js"
import { OAuthError as Errors, type OAuthError, toWireError } from "./errors.js"
import { createPkcePair, isPkceMethod } from "./pkce.js"
import {
  type PausedSignIn,
  type PendingAuthorization,
  type Records,
  secondsUntil,
  type UpstreamTokens,
} from "./records.js"
import type { Resources } from "./resources.js"
import { narrowScope, splitScope } from "./scopes.js"
import { randomToken } from "./secrets.js"
import { createBrowserCookie, type NextStep, type SignInStep } from "./steps.js"
import type { Upstream } from "./upstream.js"

/** What the consent page shows. Everything except `transactionId` is for the user's eyes. */
export type ConsentScreen = {
  /** Where the form posts. */
  action: string
  /** The name the client registered with. Anyone can register any name, so it is shown as a claim. */
  clientName: Option<string>
  /** The provider the user signs in with next. */
  provider: string
  /** The host the user returns to, which is the part of the client's identity that is verified. */
  returnsTo: string
  /** The host of the client's document, when its `client_id` is the URL of one. */
  publishedAt: Option<string>
  scope: ReadonlyArray<string>
  transactionId: string
}

/** `cookie` is the `Set-Cookie` that ties the sign-in to this browser, on the response that starts one. */
export type BrowserStep =
  | { readonly _tag: "Redirect"; readonly cookie: Option<string>; readonly location: string }
  | { readonly _tag: "Consent"; readonly cookie: Option<string>; readonly screen: ConsentScreen }
  /** What `afterSignIn` wants the user to see. */
  | { readonly _tag: "Respond"; readonly response: Response }

export type AuthorizationSettings = {
  /** The caller's `acceptSignIn`, if there is one. */
  acceptSignIn: Option<SignInCheck>
  /** The caller's `afterSignIn`, if there is one. With it, a sign-in must finish in the browser that started it. */
  afterSignIn: Option<NextStep>
  allowPlainPkce: boolean
  authorizationCodeLifetime: number
  /** `<baseUrl>/oauth/callback`: the redirect URI registered with the provider. */
  callbackUrl: string
  /** `<baseUrl>/oauth/consent`: where the consent page's form posts. */
  consentUrl: string
  consentRequired: boolean
  /** The server's base URL, sent back as `iss` (RFC 9207) when `sendIssuer` is on. */
  issuer: string
  providerName: string
  /** `<baseUrl>/oauth/resume`: where a paused sign-in goes on. */
  resumeUrl: string
  scopes: ReadonlyArray<string>
  sendIssuer: boolean
  transactionLifetime: number
}

const redirect = (location: string, cookie: Option<string> = Option.none()): BrowserStep => ({
  _tag: "Redirect",
  cookie,
  location,
})

const hostOf = (uri: string): string => new URL(uri).host

export const createAuthorization = (
  settings: AuthorizationSettings,
  records: Records,
  clients: ClientRegistry,
  upstream: Upstream,
  resources: Resources,
) => {
  const browserCookie = createBrowserCookie(settings.issuer)

  /** Whether the request with these cookies comes from the browser that started `request`. */
  const sameBrowser = (request: PendingAuthorization, cookies: string): boolean =>
    Option(request.browser).exists((secret) => browserCookie.holds(cookies, request.id, secret))

  const otherBrowser = (): OAuthError =>
    Errors.invalidRequest(
      "This sign-in was started in another browser, or its cookie is missing. Allow cookies for this site, then start again from your app.",
    )

  const secondsFromNow = (seconds: number): Date => new Date(Date.now() + seconds * 1000)

  /** Back to the client's redirect URI with `params`, its `state`, and `iss` when enabled. */
  const toClient = (redirectUri: string, state: string, params: Record<string, string>): BrowserStep => {
    const url = new URL(redirectUri)
    Object.entries(params).forEach(([name, value]) => url.searchParams.set(name, value))
    if (state !== "") url.searchParams.set("state", state)
    if (settings.sendIssuer) url.searchParams.set("iss", settings.issuer)
    return redirect(url.toString())
  }

  const errorToClient = (redirectUri: string, state: string, error: OAuthError): BrowserStep => {
    const wire = toWireError(error)
    return toClient(redirectUri, state, {
      error: wire.code,
      ...wire.description.fold(
        () => ({}),
        (description) => ({ error_description: description }),
      ),
    })
  }

  const toProvider = (request: PendingAuthorization, cookie: Option<string> = Option.none()): BrowserStep =>
    redirect(
      upstream.authorizationUrl({
        challenge: request.proxyCodeChallenge,
        redirectUri: settings.callbackUrl,
        scope: request.scope,
        state: request.id,
      }),
      cookie,
    )

  /**
   * Why a request can no longer return to its client: the client's registration lapsed, or it no
   * longer lists the redirect URI, or the server no longer allows it.
   */
  const notReturnable = async (request: PendingAuthorization): Promise<Option<OAuthError>> => {
    return (await clients.find(request.clientId)).fold(
      (problem) => Option(problem),
      (client) =>
        clients.lists(client, request.clientCallbackUrl) && clients.allows(request.clientCallbackUrl)
          ? Option.none<OAuthError>()
          : Option(Errors.invalidRequest("The client no longer lists this redirect URI.")),
    )
  }

  /** Why a verified request cannot proceed, if it cannot. */
  const pkceProblem = (challenge: Option<string>, method: string): Option<OAuthError> => {
    if (challenge.isNone()) return Option(Errors.invalidRequest("PKCE is required: send a code_challenge."))
    if (!isPkceMethod(method))
      return Option(Errors.invalidRequest(`The code_challenge_method "${method}" is not supported.`))
    if (method === "plain" && !settings.allowPlainPkce)
      return Option(Errors.invalidRequest('The code_challenge_method "plain" is not allowed; use "S256".'))
    return Option.none()
  }

  /** `resource` comes apart from the rest, because RFC 8707 lets a client repeat it. */
  const authorize = async (
    params: Partial<Record<string, string>>,
    resource: ReadonlyArray<string> = [],
  ): Promise<Either<OAuthError, BrowserStep>> => {
    const clientId = params.client_id ?? ""
    const redirectUri = params.redirect_uri ?? ""
    if (clientId === "" || redirectUri === "")
      return Left(Errors.invalidRequest("The request needs a client_id and a redirect_uri."))
    const found = await clients.find(clientId)
    const client = found.toOption()
    if (client.isNone())
      return found.fold<Either<OAuthError, BrowserStep>>(
        (problem) => Left(problem),
        () => Left(Errors.unknownClient(clientId)),
      )
    if (!client.exists((c) => clients.lists(c, redirectUri)))
      return Left(Errors.invalidRequest("That redirect_uri is not registered for this client."))
    if (!clients.allows(redirectUri))
      return Left(Errors.invalidRequest("That redirect_uri is no longer allowed by this server."))

    // Verified from here on: errors go back to the client.
    const state = params.state ?? ""
    const responseType = params.response_type ?? ""
    if (responseType !== "code")
      return Right(errorToClient(redirectUri, state, Errors.unsupportedResponseType(responseType)))
    const challenge = Option(params.code_challenge).filter((c) => c !== "")
    // RFC 7636 §4.3: a challenge without a method is "plain".
    const method = params.code_challenge_method ?? "plain"
    /** Saves the verified request and sends the user on: to the consent page, or to the provider. */
    const begin = async (audience: string): Promise<Either<OAuthError, BrowserStep>> => {
      const ownPkce = await createPkcePair()
      const request: PendingAuthorization = {
        browser: settings.afterSignIn.map(() => randomToken()).orUndefined(),
        clientCallbackUrl: redirectUri,
        clientCodeChallenge: challenge.getOrElse(() => ""),
        clientCodeChallengeMethod: method,
        clientId,
        createdAt: new Date(),
        expiresAt: secondsFromNow(settings.transactionLifetime),
        id: randomToken(),
        proxyCodeChallenge: ownPkce.challenge,
        proxyCodeVerifier: ownPkce.verifier,
        resource: audience === settings.issuer ? undefined : audience,
        // A copy: the stored record's schema holds a mutable array.
        scope: [
          ...Option(params.scope)
            .flatMap((s) => narrowScope(splitScope(s), settings.scopes))
            .getOrElse(() => settings.scopes),
        ],
        state,
      }
      await records.pending.save(request)
      const cookie = Option(request.browser).map((secret) =>
        browserCookie.set(request.id, secret, secondsUntil(request.expiresAt)),
      )
      if (!settings.consentRequired) return Right(toProvider(request, cookie))
      return Right({
        _tag: "Consent",
        cookie,
        screen: {
          action: settings.consentUrl,
          clientName: client
            .flatMap((c) => Option(c.metadata?.client_name))
            .map((name) => name.trim())
            .filter((name) => name !== ""),
          provider: settings.providerName,
          publishedAt: Option(clientId)
            .filter((id) => clients.hasDocument(id))
            .map(hostOf),
          returnsTo: hostOf(redirectUri),
          scope: request.scope,
          transactionId: request.id,
        },
      })
    }
    const audience = pkceProblem(challenge, method).fold(
      () => resources.forSignIn(resource),
      (problem) => Left<OAuthError, string>(problem),
    )
    return audience.foldAsync<Either<OAuthError, BrowserStep>>(
      (problem) => Right(errorToClient(redirectUri, state, problem)),
      begin,
    )
  }

  /** The user's answer on the consent page. */
  const decide = async (form: URLSearchParams): Promise<Either<OAuthError, BrowserStep>> => {
    const action = form.get("action")
    if (action !== "approve" && action !== "deny")
      return Left(Errors.invalidRequest('The consent form must answer "approve" or "deny".'))
    const transactionId = form.get("transaction_id") ?? ""
    if (transactionId === "") return Left(Errors.invalidRequest("The consent form has no transaction_id."))
    const answer = async (request: PendingAuthorization): Promise<Either<OAuthError, BrowserStep>> => {
      if (action === "approve") {
        const approved = { ...request, consentGiven: true }
        await records.pending.save(approved)
        return Right(toProvider(approved))
      }
      await records.pending.delete(transactionId)
      return (await notReturnable(request)).fold<Either<OAuthError, BrowserStep>>(
        () =>
          Right(
            toClient(request.clientCallbackUrl, request.state, {
              error: "access_denied",
              error_description: "The user declined to authorize the app.",
            }),
          ),
        (problem) => Left(problem),
      )
    }
    return (await records.pending.find(transactionId)).foldAsync<Either<OAuthError, BrowserStep>>(
      () => Left(Errors.invalidRequest("This sign-in request has expired. Start again from your app.")),
      answer,
    )
  }

  const issueCode = async (request: PendingAuthorization, tokens: UpstreamTokens): Promise<BrowserStep> => {
    const code = randomToken()
    await records.codes.save({
      clientId: request.clientId,
      code,
      codeChallenge: request.clientCodeChallenge,
      codeChallengeMethod: request.clientCodeChallengeMethod,
      createdAt: new Date(),
      expiresAt: secondsFromNow(settings.authorizationCodeLifetime),
      resource: request.resource,
      transactionId: request.id,
      upstreamTokens: tokens,
    })
    return toClient(request.clientCallbackUrl, request.state, { code })
  }

  /**
   * Why a sign-in is refused, if it is, or that `acceptSignIn` failed. When the server's own scopes
   * include `openid` the request always carries it (scopes.ts), so `acceptSignIn` and `afterSignIn`
   * require an id token: a sign-in that still comes back without one is refused, rather than let
   * through unchecked or handed to a step that can't tell whose it is.
   */
  const refusal = (
    request: PendingAuthorization,
    tokens: UpstreamTokens,
  ): Promise<Either<OAuthError, Option<string>>> => {
    const answer = (reason: Option<string>) => Promise.resolve(Right<OAuthError, Option<string>>(reason))
    const asks = settings.acceptSignIn.isSome() || settings.afterSignIn.isSome()
    return Option(tokens.idToken)
      .filter((idToken) => idToken !== "")
      .fold(
        () =>
          answer(
            asks && settings.scopes.includes("openid")
              ? Option("The provider sent no id token, so the account could not be checked.")
              : Option.none(),
          ),
        (idToken) =>
          settings.acceptSignIn.fold(
            () => answer(Option.none()),
            (check) =>
              check(idToken, { clientId: request.clientId, resource: request.resource ?? settings.issuer, tokens }),
          ),
      )
  }

  const backToClient = (request: PendingAuthorization, error: OAuthError): BrowserStep =>
    errorToClient(request.clientCallbackUrl, request.state, error)

  /** What `afterSignIn` and `pausedSignIn` tell the caller about a sign-in. */
  const describe = ({ request, tokens }: PausedSignIn): SignInStep => ({
    claims: Option(tokens.idToken)
      .map(idTokenClaims)
      .getOrElse(() => ({})),
    clientId: request.clientId,
    resource: request.resource ?? settings.issuer,
    resumeUrl: `${settings.resumeUrl}?${new URLSearchParams({ transaction_id: request.id })}`,
    tokens,
    transactionId: request.id,
  })

  /** Kept before the user sees the step, so it is there when they come back. */
  const pause = async (signIn: PausedSignIn, response: Response): Promise<BrowserStep> => {
    await records.paused.save(signIn)
    return { _tag: "Respond", response }
  }

  /** The user's next step, if `afterSignIn` has one, and otherwise the client's code. */
  const stepOrCode = (signIn: PausedSignIn): Promise<BrowserStep> =>
    settings.afterSignIn.fold(
      () => issueCode(signIn.request, signIn.tokens),
      async (next) =>
        (await next(describe(signIn))).foldAsync<BrowserStep>(
          (failed) => backToClient(signIn.request, failed),
          (response) =>
            response.fold(
              () => issueCode(signIn.request, signIn.tokens),
              (shown) => pause(signIn, shown),
            ),
        ),
    )

  /**
   * From the provider's tokens to the client's code, unless `acceptSignIn` refuses who signed in, or
   * fails. A resumed sign-in comes through here too, so it is checked again and can skip nothing.
   */
  const finish = async (signIn: PausedSignIn): Promise<BrowserStep> =>
    (await refusal(signIn.request, signIn.tokens)).foldAsync<BrowserStep>(
      (failed) => backToClient(signIn.request, failed),
      (refused) =>
        refused.foldAsync<BrowserStep>(
          () => stepOrCode(signIn),
          (reason) => backToClient(signIn.request, Errors.providerRejected("access_denied", Option(reason))),
        ),
    )

  /** A paused sign-in, for the browser that started it alone. */
  const paused = async (id: string, cookies: string): Promise<Either<OAuthError, PausedSignIn>> =>
    (await records.paused.find(id))
      .toEither(Errors.invalidRequest("This sign-in has expired or was already completed. Start again from your app."))
      .filterOrElse(({ request }) => sameBrowser(request, cookies), otherBrowser)

  /** The paused sign-in `id`, for a route that does the step itself. */
  const pausedSignIn = async (id: string, cookies: string): Promise<Option<SignInStep>> =>
    (await paused(id, cookies)).toOption().map(describe)

  /** Back from the step: ends the sign-in, or shows what `afterSignIn` still wants. */
  const resume = async (url: URL, cookies: string): Promise<Either<OAuthError, BrowserStep>> => {
    const id = url.searchParams.get("transaction_id") ?? ""
    // Checked where it lies, so a request from another browser can't end someone's sign-in.
    return (await paused(id, cookies)).foldAsync<Either<OAuthError, BrowserStep>>(
      (problem) => Left(problem),
      async () =>
        (await records.paused.take(id)).foldAsync<Either<OAuthError, BrowserStep>>(
          () => Left(Errors.invalidRequest("This sign-in was already completed.")),
          async (signIn) => {
            const ended = await Try.fromPromise(
              notReturnable(signIn.request).then((problem) =>
                problem.foldAsync<Either<OAuthError, BrowserStep>>(
                  async () => Right(await finish(signIn)),
                  (reason) => Left(reason),
                ),
              ),
            )
            // Put back when the store fails, so the user can load the page again. A second failure says no more.
            return ended.foldAsync(
              (error) =>
                records.paused
                  .save(signIn)
                  .catch(() => {})
                  .then(() => Promise.reject(error)),
              (step) => Promise.resolve(step),
            )
          },
        ),
    )
  }

  /** The provider sends the user back here, with a code or with an error. */
  const callback = async (url: URL, cookies = ""): Promise<Either<OAuthError, BrowserStep>> => {
    const state = url.searchParams.get("state") ?? ""
    if (state === "") return Left(Errors.invalidRequest("The provider's response has no state."))
    // Consumed whatever the outcome, so one sign-in cannot be completed twice.
    return (await records.pending.take(state)).foldAsync<Either<OAuthError, BrowserStep>>(
      () => Left(Errors.invalidRequest("This sign-in request has expired or was already completed.")),
      async (request) =>
        (await notReturnable(request)).foldAsync<Either<OAuthError, BrowserStep>>(
          () => complete(request, url, cookies),
          (problem) => Left(problem),
        ),
    )
  }

  /** Finishes a sign-in the provider sent back, whose request can still return to its client. */
  const complete = async (
    request: PendingAuthorization,
    url: URL,
    cookies: string,
  ): Promise<Either<OAuthError, BrowserStep>> => {
    // Without consent on record, the user was sent to the provider some other way than the consent page.
    if (settings.consentRequired && request.consentGiven !== true)
      return Left(Errors.invalidRequest("This sign-in request was not approved on the consent page."))
    if (settings.afterSignIn.isSome() && !sameBrowser(request, cookies)) return Left(otherBrowser())

    const back = (error: OAuthError): BrowserStep => backToClient(request, error)
    const providerError = Option(url.searchParams.get("error")).filter((e) => e !== "")
    if (providerError.isSome())
      return Right(
        back(
          Errors.providerRejected(
            providerError.getOrElse(() => ""),
            Option(url.searchParams.get("error_description")).filter((d) => d !== ""),
          ),
        ),
      )
    const code = Option(url.searchParams.get("code")).filter((c) => c !== "")
    if (code.isNone())
      return Right(back(Errors.providerUnavailable("The provider returned neither a code nor an error.")))

    const exchanged = await upstream.exchangeCode({
      code: code.getOrElse(() => ""),
      redirectUri: settings.callbackUrl,
      scope: request.scope,
      verifier: request.proxyCodeVerifier,
    })
    return exchanged.fold(
      (error) => Promise.resolve(Right<OAuthError, BrowserStep>(back(error))),
      async (tokens) => Right<OAuthError, BrowserStep>(await finish({ request, tokens })),
    )
  }

  return { authorize, callback, decide, pausedSignIn, resume }
}
