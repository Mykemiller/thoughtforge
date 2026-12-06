// FDY-591 (ADM-1.7i): the Faraday gate decision in proxy.ts, made before any route renders.
// No network: global fetch is replaced for proxy() (which reads process.env), and injected for faradayGateRewrite.
import { afterEach, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { NextRequest } from "next/server";
import { clearGateCache } from "../../lib/faraday-gate/server/check";
import { proxy, config } from "../../proxy";
import { sha256Hex } from "./access";
import { TF_GATE_PUBLIC_PATHS } from "./faradayGate";
import {
  GATE_EMAIL_HEADER,
  GATE_ROUTE,
  GATE_VIEW_HEADER,
  decodeGateEmail,
  faradayGateRewrite,
  isFaradayGatedPage,
  isGateRoute,
  parseGateView,
  stripGateHeaders,
} from "./faradayGateProxy";

const SUPA = "https://ycadmmngkdhvpcsrcuaq.supabase.co";
const BASE_ENV = { NEXT_PUBLIC_SUPABASE_URL: SUPA, SUPABASE_SERVICE_ROLE_KEY: "svc", NEXT_PUBLIC_SUPABASE_ANON_KEY: "anon" };
const ENV_KEYS = ["NEXT_PUBLIC_SUPABASE_URL", "SUPABASE_SERVICE_ROLE_KEY", "NEXT_PUBLIC_SUPABASE_ANON_KEY", "FARADAY_GATE_ENFORCE", "TF_ACCESS_KEY"];
const ACCESS_KEY = "example-magic-word-not-a-secret";

type Answer = { status?: number; json: unknown };
type Call = { url: string; body: Record<string, unknown> | null };
let calls: Call[] = [];
let rpc: (body: Record<string, unknown> | null) => Answer = () => ({ json: { allowed: true, reason: "open", mode: "open" } });
let user: Answer = { status: 401, json: {} };

function fakeFetch(): typeof fetch {
  return (async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = String(input instanceof Request ? input.url : input);
    const body = init.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : null;
    calls.push({ url, body });
    const out = url.includes("/auth/v1/user") ? user : rpc(body);
    return new Response(JSON.stringify(out.json), { status: out.status ?? 200, headers: { "Content-Type": "application/json" } });
  }) as unknown as typeof fetch;
}

const realFetch = globalThis.fetch;
const savedEnv: Record<string, string | undefined> = {};
function setEnv(env: Record<string, string | undefined>) {
  for (const k of ENV_KEYS) delete process.env[k];
  for (const [k, v] of Object.entries(env)) if (v !== undefined) process.env[k] = v;
}

beforeEach(() => {
  clearGateCache();
  calls = [];
  user = { status: 401, json: {} };
  rpc = () => ({ json: { allowed: true, reason: "open", mode: "open" } });
  for (const k of ENV_KEYS) savedEnv[k] = process.env[k];
  globalThis.fetch = fakeFetch();
  setEnv(BASE_ENV);
});
afterEach(() => {
  globalThis.fetch = realFetch;
  setEnv(savedEnv);
});

const invite = () => ({ json: { allowed: false, reason: "no_grant", mode: "invite" } });
function req(path: string, headers: Record<string, string> = {}) {
  return new NextRequest(new URL(path, "https://thoughtforge.test"), { headers });
}
/** What the proxy decided, read from the response Next would act on. */
function outcome(res: Response) {
  const rewrite = res.headers.get("x-middleware-rewrite");
  const override = (res.headers.get("x-middleware-override-headers") ?? "").split(",").filter(Boolean);
  const forwarded = (name: string) => (override.includes(name) ? res.headers.get(`x-middleware-request-${name}`) : null);
  return {
    status: res.status,
    next: res.headers.get("x-middleware-next") === "1",
    rewritePath: rewrite ? new URL(rewrite).pathname : null,
    location: res.headers.get("location"),
    view: forwarded(GATE_VIEW_HEADER),
    email: forwarded(GATE_EMAIL_HEADER),
    locked: forwarded("x-tf-locked"),
    cacheControl: res.headers.get("cache-control"),
  };
}
const GATED_PAGES = ["/ask", "/interview", "/interview/gilbert-faraday", "/podcast", "/podcast/PP-20261107-01"];

test("open mode: every gated page passes, with only the mode probe (no identity or per-email lookup)", async () => {
  for (const p of GATED_PAGES) {
    const o = outcome(await proxy(req(p, { cookie: "fgate_at=tok" })));
    assert.equal(o.next, true, p);
    assert.equal(o.rewritePath, null, p);
  }
  assert.ok(calls.length >= 1);
  for (const c of calls) {
    assert.match(c.url, /\/rest\/v1\/rpc\/estate_entitled$/);
    assert.equal(c.body?.p_email, null, "only the anonymous mode probe");
  }
  assert.equal(calls.length, 1, "the probe is cached across requests");
});

test("invite mode, no grant: each gated page is rewritten to the gate route with view 'request'", async () => {
  rpc = invite;
  for (const p of GATED_PAGES) {
    const o = outcome(await proxy(req(p)));
    assert.equal(o.status, 200, p);
    assert.equal(o.rewritePath, GATE_ROUTE, p);
    assert.equal(o.view, "request", p);
    assert.equal(o.email, null, p);
    assert.equal(o.cacheControl, "private, no-store", p);
  }
});

test("waitlist mode: view 'waitlist'", async () => {
  rpc = () => ({ json: { allowed: false, reason: "waitlist_mode", mode: "waitlist" } });
  assert.equal(outcome(await proxy(req("/podcast"))).view, "waitlist");
});

test("signed in, grant expired: view 'expired', and the email reaches the gate route encoded", async () => {
  user = { json: { email: "Ada+tf@example.com" } };
  rpc = (b) => (b?.p_email ? { json: { allowed: false, reason: "expired", mode: "invite" } } : invite());
  const o = outcome(await proxy(req("/interview", { cookie: "fgate_at=tok" })));
  assert.equal(o.rewritePath, GATE_ROUTE);
  assert.equal(o.view, "expired");
  assert.equal(decodeGateEmail(o.email), "ada+tf@example.com");
});

test("signed in with a grant: passes", async () => {
  user = { json: { email: "ada@example.com" } };
  rpc = (b) => (b?.p_email ? { json: { allowed: true, reason: "grant", mode: "invite" } } : invite());
  assert.equal(outcome(await proxy(req("/ask", { cookie: "fgate_at=tok" }))).next, true);
});

test("probe error: passes unless FARADAY_GATE_ENFORCE is exactly '1', then view 'unavailable'", async () => {
  rpc = () => ({ status: 404, json: { code: "PGRST202" } });
  for (const enforce of [undefined, "0", "true", "yes"]) {
    clearGateCache();
    setEnv({ ...BASE_ENV, FARADAY_GATE_ENFORCE: enforce });
    assert.equal(outcome(await proxy(req("/podcast"))).next, true, String(enforce));
  }
  setEnv({ ...BASE_ENV, FARADAY_GATE_ENFORCE: "1" });
  const o = outcome(await proxy(req("/podcast")));
  assert.equal(o.rewritePath, GATE_ROUTE);
  assert.equal(o.view, "unavailable");
});

test("missing or foreign config: no network call; passes unless enforced", async () => {
  setEnv({});
  assert.equal(outcome(await proxy(req("/podcast"))).next, true);
  setEnv({ ...BASE_ENV, NEXT_PUBLIC_SUPABASE_URL: "https://xgbpmlkanxewtfizloay.supabase.co" });
  assert.equal(outcome(await proxy(req("/podcast"))).next, true);
  setEnv({ FARADAY_GATE_ENFORCE: "1" });
  assert.equal(outcome(await proxy(req("/podcast"))).view, "unavailable");
  assert.equal(calls.length, 0);
});

test("carve-outs: the feed and cover art pass untouched in every mode, with no gate lookup", async () => {
  rpc = invite;
  setEnv({ ...BASE_ENV, FARADAY_GATE_ENFORCE: "1" });
  for (const p of TF_GATE_PUBLIC_PATHS) {
    const res = await proxy(req(p, { [GATE_VIEW_HEADER]: "request" }));
    const o = outcome(res);
    assert.equal(o.next, true, p);
    assert.equal(o.rewritePath, null, p);
    assert.equal(res.headers.get("x-middleware-override-headers"), null, `${p}: request passed on as is`);
  }
  assert.equal(calls.length, 0);
});

test("gate route: never gated itself, and a client copy of the gate headers is stripped", async () => {
  rpc = invite;
  const res = await proxy(req(GATE_ROUTE, { [GATE_VIEW_HEADER]: "expired", [GATE_EMAIL_HEADER]: "victim%40example.com" }));
  const o = outcome(res);
  assert.equal(o.next, true);
  assert.equal(o.rewritePath, null);
  assert.equal(o.view, null);
  assert.equal(o.email, null);
  assert.ok(!(res.headers.get("x-middleware-override-headers") ?? "").includes(GATE_VIEW_HEADER));
  assert.equal(calls.length, 0);
  assert.equal(isGateRoute(GATE_ROUTE), true);
  assert.equal(isFaradayGatedPage(GATE_ROUTE), false);
});

test("spoofed gate headers are stripped: a passing request carries none, a refused one carries the proxy's own", async () => {
  const spoof = { [GATE_VIEW_HEADER]: "waitlist", [GATE_EMAIL_HEADER]: "spoof%40example.com" };
  let o = outcome(await proxy(req("/podcast", spoof)));
  assert.equal(o.next, true);
  assert.equal(o.view, null);
  assert.equal(o.email, null);
  clearGateCache();
  rpc = invite;
  o = outcome(await proxy(req("/ask", spoof)));
  assert.equal(o.view, "request");
  assert.equal(o.email, null);
});

test("magic-word wall still runs first and behaves as before", async () => {
  rpc = invite;
  setEnv({ ...BASE_ENV, TF_ACCESS_KEY: ACCESS_KEY });
  // Locked by the wall: the page's locked form renders and the gate steps aside (no lookup).
  for (const p of ["/ask", "/interview", "/interview/gilbert-faraday"]) {
    const o = outcome(await proxy(req(p)));
    assert.equal(o.rewritePath, p, p);
    assert.equal(o.locked, "1", p);
    assert.equal(o.view, null, p);
  }
  assert.equal(calls.length, 0, "a locked request never reaches the gate");
  // Wrong word: redirect with ?denied=1; right word: set the cookie and redirect without the query.
  assert.match(outcome(await proxy(req("/ask?key=wrong"))).location ?? "", /\/ask\?denied=1$/);
  const ok = await proxy(req(`/ask?key=${ACCESS_KEY}`));
  assert.equal(ok.status, 307);
  assert.match(ok.headers.get("set-cookie") ?? "", /tf_access=/);
  // API without the word: 401, no lookup.
  assert.equal((await proxy(req("/api/ask"))).status, 401);
  assert.equal(calls.length, 0);
  // Past the wall: the Faraday gate applies to pages...
  const cookie = `tf_access=${await sha256Hex(ACCESS_KEY)}`;
  const o = outcome(await proxy(req("/ask", { cookie })));
  assert.equal(o.rewritePath, GATE_ROUTE);
  assert.equal(o.view, "request");
  // ...while gated API routes keep their own check (tfGateApiDenial), so the proxy lets them through.
  for (const p of ["/api/ask", "/api/interview", "/api/interview/voice", "/api/health"]) assert.equal(outcome(await proxy(req(p, { cookie }))).next, true, p);
});

test("a client-sent x-tf-locked does not skip the proxy's gate", async () => {
  rpc = invite;
  const o = outcome(await proxy(req("/ask", { "x-tf-locked": "1" })));
  assert.equal(o.rewritePath, GATE_ROUTE);
});

test("paths outside the gated surfaces are not gated", async () => {
  rpc = invite;
  for (const p of ["/", "/panel", "/panel/gilbert-faraday", "/askew", "/podcasts", "/api/panel", "/api/faraday-gate/send-code", "/_next/static/x.js"]) {
    assert.equal(isFaradayGatedPage(p), false, p);
  }
  for (const p of ["/askew", "/podcasts"]) assert.equal(outcome(await proxy(req(p))).next, true, p);
  assert.equal(calls.length, 0);
});

test("matcher: scoped to the gated prefixes, the gate route, nothing else", () => {
  const m = config.matcher;
  for (const e of ["/ask", "/ask/:path*", "/interview", "/interview/:path*", "/podcast", "/podcast/:path*", "/_faraday-gate", "/_faraday-gate/:path*"]) assert.ok(m.includes(e), e);
  for (const e of m) {
    assert.ok(!e.startsWith("/api/faraday-gate"), e);
    assert.ok(e !== "/" && !e.startsWith("/:") && !e.startsWith("/("), `catch-all ${e}`);
  }
});

test("faradayGateRewrite with injected deps; header helpers", async () => {
  const fetchImpl = (async () => new Response(JSON.stringify({ allowed: false, reason: "no_grant", mode: "invite" }), { status: 200 })) as unknown as typeof fetch;
  const r = await faradayGateRewrite(req("/podcast"), new Headers(), { env: BASE_ENV, fetchImpl });
  assert.ok(r);
  assert.equal(outcome(r!).view, "request");
  assert.equal(await faradayGateRewrite(req("/panel"), new Headers(), { env: BASE_ENV, fetchImpl }), null);

  const h = stripGateHeaders(new Headers({ [GATE_VIEW_HEADER]: "x", [GATE_EMAIL_HEADER]: "y", cookie: "a=b" }));
  assert.equal(h.get(GATE_VIEW_HEADER), null);
  assert.equal(h.get(GATE_EMAIL_HEADER), null);
  assert.equal(h.get("cookie"), "a=b");
  for (const v of ["request", "expired", "waitlist", "unavailable"]) assert.equal(parseGateView(v), v);
  for (const v of ["pass", "", null, "REQUEST", "request "]) assert.equal(parseGateView(v), null);
  assert.equal(decodeGateEmail("a%40b.co"), "a@b.co");
  assert.equal(decodeGateEmail("%E0%A4%A"), null);
  assert.equal(decodeGateEmail(null), null);
});
