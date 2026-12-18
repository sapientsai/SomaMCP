// The small HTML pages a page link shows on its way to the page itself. No scripts: the CSP forbids them.

import { escapeHtml, PAGE_SECURITY_HEADERS } from "../utils/html.js"

/**
 * The page headers, with two changes. `form-action 'self'`: `default-src` doesn't cover where a form may
 * post. And `same-origin` in place of `no-referrer`, under which Chrome posts the form with `Origin: null`:
 * the link's token still never leaves this origin.
 */
const SCREEN_HEADERS: Readonly<Record<string, string>> = {
  ...PAGE_SECURITY_HEADERS,
  "Content-Security-Policy": `${PAGE_SECURITY_HEADERS["Content-Security-Policy"] ?? ""}; form-action 'self'`,
  "Content-Type": "text/html; charset=utf-8",
  "Referrer-Policy": "same-origin",
}

const STYLE =
  "body{font-family:system-ui,-apple-system,sans-serif;background:#0a0a0a;color:#e0e0e0;display:grid;place-items:center;min-height:100vh;margin:0}" +
  "main{max-width:28rem;padding:2rem;background:#1a1a1a;border:1px solid #2a2a2a;border-radius:8px}" +
  "h1{font-size:1.25rem;margin:0 0 1rem;color:#fff}p{line-height:1.5}" +
  "button{font:inherit;padding:.5rem 1.25rem;border-radius:6px;border:0;background:#2563eb;color:#fff;cursor:pointer}"

const page = (title: string, body: string): string => `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${escapeHtml(title)}</title>
  <style>${STYLE}</style>
</head>
<body><main><h1>${escapeHtml(title)}</h1>${body}</main></body>
</html>`

export const screen = (status: number, title: string, body: string): Response =>
  new Response(page(title, body), { headers: SCREEN_HEADERS, status })

/**
 * What a page link shows on GET: a button that posts the token back. Opening the link does not use it
 * up, so a link preview or a client that fetches the URL can't spend it before the person clicks.
 */
export const confirmScreen = (action: string, token: string): Response =>
  screen(
    200,
    "Open the page",
    `<p>This link opens the page in this browser. It works once, and only for a few minutes.</p>
<form method="post" action="${escapeHtml(action)}"><input type="hidden" name="t" value="${escapeHtml(token)}"><button type="submit">Open</button></form>`,
  )

export const expiredScreen = (): Response =>
  screen(
    410,
    "This link has expired",
    "<p>Page links work once, and only for a few minutes. Ask in the chat for a new one.</p>",
  )

export const signedOutScreen = (): Response =>
  screen(401, "Open this page from the chat", "<p>This page opens from a link the chat gives you. Ask it for one.</p>")

export const forbiddenScreen = (): Response =>
  screen(403, "Request refused", "<p>This request didn't come from this site's own pages.</p>")

export const methodScreen = (): Response => {
  const response = screen(405, "Method not allowed", "<p>Open this link in a browser.</p>")
  response.headers.set("Allow", "GET, HEAD, POST")
  return response
}
