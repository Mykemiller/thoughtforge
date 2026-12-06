/**
 * Access gate for /ask, /api/ask and, since TH-49, /interview and /api/interview (TH-32 §6, TF-DEC-05: audience is the owner only).
 * Next 16 "proxy" file (the pack named middleware.ts; Next 16 deprecates that convention
 * in favour of proxy.ts with the same request/response API).
 *
 *  - cookie tf_access == sha256hex(TF_ACCESS_KEY)      -> allow
 *  - ?key=<TF_ACCESS_KEY>                               -> set the cookie (httpOnly, secure,
 *                                                          sameSite lax, 90 days) and redirect
 *                                                          to the same path without the query
 *  - otherwise                                          -> /ask renders locked (x-tf-locked: 1) with a
 *                                                          magic-word form; a wrong ?key= redirects to
 *                                                          /ask?denied=1 so the page can say so;
 *                                                          /api/ask answers 401
 *  - TF_ACCESS_KEY unset (local dev)                    -> allow everything, warn once
 *
 * FDY-591 (ADM-1.7i): after the wall, the Faraday beta gate decides here too, BEFORE any route renders
 * (src/lib/faradayGateProxy.ts). The wall still runs first and behaves exactly as before. Only a request
 * the wall lets through (allowed, or no TF_ACCESS_KEY) reaches the gate; a request the wall locks renders the
 * locked magic-word form and the gate steps aside, as in FaradayGateBoundary. /podcast is not behind the wall,
 * so it goes straight to the gate, except the feed and cover art (TF_GATE_PUBLIC_PATHS), which stay public.
 * A refusal is rewritten to /_faraday-gate; the layouts keep their own gate as defense in depth.
 */
import { NextResponse, type NextRequest } from "next/server";
import { ACCESS_COOKIE, ACCESS_COOKIE_MAX_AGE, cookieMatchesKey, isGatedPath, queryKeyMatches, sha256Hex } from "@/src/lib/access";
import { faradayGateRewrite, isFaradayPublicPath, isGateRoute, stripGateHeaders } from "@/src/lib/faradayGateProxy";

let warned = false;

export async function proxy(req: NextRequest) {
  const { pathname, searchParams } = req.nextUrl;
  // FDY-433 carve-out: the podcast feed and cover art are public in every mode; nothing below touches them.
  if (isFaradayPublicPath(pathname)) return NextResponse.next();
  // FDY-591: the gate's own request headers never come from a client.
  const forwarded = stripGateHeaders(req.headers);
  if (isGateRoute(pathname)) return NextResponse.next({ request: { headers: forwarded } });
  if (!isGatedPath(pathname)) return afterWall(req, forwarded);

  const key = process.env.TF_ACCESS_KEY;
  if (!key) {
    if (!warned) {
      warned = true;
      console.warn("[tf-access] TF_ACCESS_KEY is not set: /ask and /api/ask are open. Set it before deploying.");
    }
    return afterWall(req, forwarded);
  }

  const cookie = req.cookies.get(ACCESS_COOKIE)?.value;
  if (await cookieMatchesKey(cookie, key)) return afterWall(req, forwarded);

  const presented = searchParams.get("key");
  if (presented && (await queryKeyMatches(presented, key))) {
    const url = req.nextUrl.clone();
    url.searchParams.delete("key");
    const res = NextResponse.redirect(url);
    res.cookies.set({
      name: ACCESS_COOKIE,
      value: await sha256Hex(key),
      httpOnly: true,
      secure: true,
      sameSite: "lax",
      path: "/",
      maxAge: ACCESS_COOKIE_MAX_AGE,
    });
    return res;
  }

  if (pathname.startsWith("/api/")) {
    return NextResponse.json({ error: "This room is private." }, { status: 401 });
  }
  if (presented) {
    // Wrong magic word: redirect so the guess never stays in the address bar; ?denied=1 lets the page say so.
    const clean = req.nextUrl.clone();
    clean.searchParams.delete("key");
    clean.searchParams.set("denied", "1");
    return NextResponse.redirect(clean);
  }
  const headers = new Headers(forwarded);
  headers.set("x-tf-locked", "1");
  return NextResponse.rewrite(req.nextUrl, { request: { headers } });
}

/** FDY-591: the Faraday gate, for requests the wall let through (or that it does not cover). */
async function afterWall(req: NextRequest, forwarded: Headers): Promise<NextResponse> {
  return (await faradayGateRewrite(req, forwarded)) ?? NextResponse.next({ request: { headers: forwarded } });
}

export const config = {
  // The magic-word wall's paths (src/lib/access GATED_PREFIXES), then FDY-591's: /podcast for the Faraday gate
  // (the feed and cover art pass through untouched in code) and the gate route, so a client copy of its headers is stripped.
  matcher: [
    "/ask", "/ask/:path*", "/api/ask", "/api/ask/:path*", "/interview", "/interview/:path*", "/api/interview", "/api/interview/:path*", "/api/health", "/api/health/:path*",
    "/podcast", "/podcast/:path*", "/_faraday-gate", "/_faraday-gate/:path*",
  ],
};
