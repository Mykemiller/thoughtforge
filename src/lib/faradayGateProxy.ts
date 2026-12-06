/**
 * FDY-591 (ADM-1.7i): the Faraday beta gate decision, made in proxy.ts BEFORE any route renders.
 *
 * Why: the gate used to run only in the layouts (FaradayGateBoundary). In the App Router a layout and its page
 * render in parallel, so when the layout returned the gate page the page's server component still ran and its
 * RSC payload streamed to the refused visitor. The proxy now decides first; a refusal is REWRITTEN (not
 * redirected: the address bar keeps the visitor's URL) to the internal gate route /_faraday-gate
 * (app/%5Ffaraday-gate), which renders the vendored <GatePage/> with the same props the layout uses. The view
 * and the signed-in email travel in REQUEST headers the proxy sets, never in the URL, and any copy a client
 * sends is stripped first, on every path the proxy sees, so they cannot be spoofed.
 *
 * Policy is exactly the layout's: tfGateDecision (src/lib/faradayGate.ts) unchanged. Open mode passes with only
 * the cached mode probe (no identity lookup); a probe error or missing config passes unless
 * FARADAY_GATE_ENFORCE === "1". The podcast feed and cover art (TF_GATE_PUBLIC_PATHS) are never gated. API
 * routes keep their own check (tfGateApiDenial), so the proxy gates pages only.
 */
import { NextResponse, type NextRequest } from "next/server";
import type { GateView } from "../../lib/faraday-gate/core";
import { TF_GATE_PUBLIC_PATHS, tfGateDecision } from "./faradayGate";

/** The internal gate route. The folder is app/%5Ffaraday-gate because a plain `_` folder is private in the App Router. */
export const GATE_ROUTE = "/_faraday-gate";
/** Request headers set by the proxy for the gate route. Stripped from every incoming request first. */
export const GATE_VIEW_HEADER = "x-tf-gate-view";
export const GATE_EMAIL_HEADER = "x-tf-gate-email";

/** The page surfaces behind the Faraday gate (the layouts with <FaradayGateBoundary>). */
export const FARADAY_GATED_PAGE_PREFIXES = ["/ask", "/interview", "/podcast"] as const;

export type GateDenialView = Exclude<GateView, "pass">;
const DENIAL_VIEWS: readonly GateDenialView[] = ["request", "expired", "waitlist", "unavailable"];

type Env = Record<string, string | undefined>;
export type GateProxyDeps = { env?: Env; fetchImpl?: typeof fetch };

const underPrefix = (pathname: string, p: string) => pathname === p || pathname.startsWith(`${p}/`);

/** True for the gate route itself (never gated: that would loop). */
export function isGateRoute(pathname: string): boolean {
  return underPrefix(pathname, GATE_ROUTE);
}

/** True for the FDY-433 carve-outs (podcast feed and cover art): public in every gate mode. */
export function isFaradayPublicPath(pathname: string): boolean {
  return (TF_GATE_PUBLIC_PATHS as readonly string[]).includes(pathname);
}

/** True when the proxy must make the Faraday gate decision for this path. */
export function isFaradayGatedPage(pathname: string): boolean {
  if (isFaradayPublicPath(pathname)) return false;
  if (isGateRoute(pathname)) return false;
  return FARADAY_GATED_PAGE_PREFIXES.some((p) => underPrefix(pathname, p));
}

/** A copy of the request headers without any client-sent gate header. */
export function stripGateHeaders(incoming: Headers): Headers {
  const h = new Headers(incoming);
  h.delete(GATE_VIEW_HEADER);
  h.delete(GATE_EMAIL_HEADER);
  return h;
}

/** The denial view named by the header, or null when it is missing or not a denial view. */
export function parseGateView(raw: string | null | undefined): GateDenialView | null {
  return DENIAL_VIEWS.find((v) => v === raw) ?? null;
}

/** Header values must be ByteStrings, so the email is percent-encoded on the way in and decoded here. */
export function decodeGateEmail(raw: string | null | undefined): string | null {
  if (!raw) return null;
  try {
    return decodeURIComponent(raw) || null;
  } catch {
    return null;
  }
}

/**
 * The gate step. Null to let the request through; otherwise a rewrite to the gate route.
 * `requestHeaders` are the (already stripped) headers to forward.
 */
export async function faradayGateRewrite(req: NextRequest, requestHeaders: Headers, deps: GateProxyDeps = {}): Promise<NextResponse | null> {
  if (!isFaradayGatedPage(req.nextUrl.pathname)) return null;
  const d = await tfGateDecision({ cookieHeader: req.headers.get("cookie") }, deps);
  if (d.pass) return null;

  const headers = new Headers(requestHeaders);
  headers.set(GATE_VIEW_HEADER, parseGateView(d.view) ?? "unavailable");
  if (d.email) headers.set(GATE_EMAIL_HEADER, encodeURIComponent(d.email));
  const url = req.nextUrl.clone();
  url.pathname = GATE_ROUTE; // the query string stays (Next's _rsc cache-buster among it); the gate ignores it
  const res = NextResponse.rewrite(url, { request: { headers } });
  res.headers.set("Cache-Control", "private, no-store");
  return res;
}
