/**
 * Content-Security-Policy with a per-request nonce.
 *
 * This used to be a static header in next.config.mjs with `script-src 'self'`.
 * It passed every local check and broke the first real deployment: the App
 * Router streams its render payload as inline <script> tags
 * (`self.__next_f.push(...)`), the static policy blocked all of them, and the
 * page hydrated against nothing and went blank. Server-rendered HTML arrived
 * intact -- curl showed the full page -- which is why it looked fine until a
 * browser executed it.
 *
 * The fix keeps the property the static policy was for -- no inline script
 * runs unless we emitted it -- without `'unsafe-inline'`. Each request gets a
 * fresh nonce; Next reads it from the request's CSP header and stamps it on
 * every script it renders. An injected <script> has no nonce and is refused.
 * `'strict-dynamic'` lets those trusted scripts load the chunks they import,
 * so `'self'` stays only as a fallback for browsers that predate it.
 *
 * This works only because every page is `force-dynamic`: a nonce cannot be
 * baked into statically prerendered HTML. A future static page would need
 * its own answer, and would show up as exactly this blank-page failure.
 */

import { NextResponse, type NextRequest } from "next/server";

export function middleware(request: NextRequest) {
  const nonce = btoa(crypto.randomUUID());
  const isDev = process.env.NODE_ENV === "development";

  const csp = [
    "default-src 'self'",
    // React's dev build uses eval for error overlays; production never does.
    `script-src 'self' 'nonce-${nonce}' 'strict-dynamic'${isDev ? " 'unsafe-eval'" : ""}`,
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data:",
    "font-src 'self'",
    "connect-src 'self'",
    "form-action 'self'",
    "frame-ancestors 'none'",
    "base-uri 'none'",
    "object-src 'none'",
    "upgrade-insecure-requests",
  ].join("; ");

  const requestHeaders = new Headers(request.headers);
  requestHeaders.set("x-nonce", nonce);
  requestHeaders.set("Content-Security-Policy", csp);

  const response = NextResponse.next({ request: { headers: requestHeaders } });
  response.headers.set("Content-Security-Policy", csp);
  return response;
}

export const config = {
  matcher: [
    {
      // Static chunks are scripts themselves, not documents; a policy on them
      // does nothing. Prefetches don't render, so they need no nonce either.
      source: "/((?!_next/static|_next/image|favicon.ico).*)",
      missing: [
        { type: "header", key: "next-router-prefetch" },
        { type: "header", key: "purpose", value: "prefetch" },
      ],
    },
  ],
};
