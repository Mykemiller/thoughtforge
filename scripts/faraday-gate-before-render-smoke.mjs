#!/usr/bin/env node
// FDY-591 (ADM-1.7i): end-to-end smoke for "the gate decides before any route renders", against a real
// `next build && next start`. A local mock answers estate_entitled (and returns no rows for any table read), so
// nothing touches Supabase and no gate mode changes anywhere. The mock URL carries the project-of-record ref in
// its path, because the app refuses any Supabase URL that does not name it.
//
//   npm run smoke:gate            (builds first)
//   npm run smoke:gate -- --no-build   (reuse a .next built with the same NEXT_PUBLIC_SUPABASE_URL)
//
// Checks, for every gated page (/ask, /interview, /interview/<slug>, /podcast, /podcast/<episode>):
//  - mode "invite", no grant: a normal GET shows the gate page and an `RSC: 1` GET carries the gate's props, and
//    NEITHER contains the page-unique marker (the page's server component never ran);
//  - the magic-word wall (TF_ACCESS_KEY set) still runs first: no cookie → the locked form, no gate; with the
//    cookie → the gate, no marker;
//  - mode "open": every page renders as before (marker present in both responses), no gate;
//  - in every mode the podcast feed and cover art stay public, and /_faraday-gate on its own is a 404 even with
//    a spoofed view header.
import http from "node:http";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

const MOCK_PORT = 54403;
const APP_PORT = 4103;
const MOCK_URL = `http://127.0.0.1:${MOCK_PORT}/ycadmmngkdhvpcsrcuaq`;
const ACCESS_KEY = "smoke-magic-word-not-a-secret";
const EPISODE = JSON.parse(readFileSync(new URL("../fixtures/podcast/library.json", import.meta.url), "utf8")).episodes.find((e) => e.status === "published");

// Page-unique markers: strings only the real page renders (in its HTML and in its RSC payload).
const ROUTES = [
  { path: "/ask", marker: "Eight advisors answer from their own domain", wall: true },
  { path: "/interview", marker: "Pick who you want to sit down with", wall: true },
  { path: "/interview/gilbert-faraday", marker: "Measured, dry, never hurried", wall: true },
  { path: "/podcast", marker: "argue them in the open", wall: false },
  { path: `/podcast/${EPISODE.episode_id}`, marker: EPISODE.title.split("&")[0].trim(), wall: false },
];
const GATE_HTML = /Request demo access|Join the waitlist/;
const GATE_RSC = /"view":"(request|expired|waitlist|unavailable)"/;
const LOCKED = /Say the magic word/;

let mode = "invite";
const mock = http.createServer((req, res) => {
  req.resume();
  req.on("end", () => {
    if (req.method === "POST" && req.url?.includes("/rest/v1/rpc/estate_entitled")) {
      const answer = mode === "open" ? { allowed: true, reason: "open", mode: "open" } : { allowed: false, reason: "no_grant", mode: "invite" };
      res.writeHead(200, { "Content-Type": "application/json" });
      return res.end(JSON.stringify(answer));
    }
    if (req.url?.includes("/auth/v1/")) {
      res.writeHead(401, { "Content-Type": "application/json" });
      return res.end("{}");
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end("[]");
  });
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const BUILD_ENV = {
  ...process.env,
  NEXT_PUBLIC_SUPABASE_URL: MOCK_URL,
  NEXT_PUBLIC_SUPABASE_ANON_KEY: "smoke-test-not-a-key",
  SUPABASE_SERVICE_ROLE_KEY: "smoke-test-not-a-key",
  TF_MOCK: "1",
};
delete BUILD_ENV.FARADAY_GATE_ENFORCE;
delete BUILD_ENV.TF_ACCESS_KEY;

async function startApp(extraEnv = {}) {
  try {
    await fetch(`http://127.0.0.1:${APP_PORT}/`);
    throw new Error(`port ${APP_PORT} is already in use; stop that server first`);
  } catch (e) {
    if (String(e?.message).includes("already in use")) throw e;
  }
  // Own process group, so stop() also ends next-server (killing only the launcher leaves it running).
  const child = spawn("node_modules/.bin/next", ["start", "-p", String(APP_PORT)], { env: { ...BUILD_ENV, ...extraEnv }, stdio: "ignore", detached: true });
  const stop = () => { try { process.kill(-child.pid, "SIGTERM"); } catch { /* gone */ } };
  for (let i = 0; i < 60; i++) {
    try { await fetch(`http://127.0.0.1:${APP_PORT}/podcast/cover-600.png`); return { stop }; } catch { await sleep(500); }
  }
  stop();
  throw new Error("next start did not come up");
}

async function get(path, headers = {}) {
  let r = await fetch(`http://127.0.0.1:${APP_PORT}${path}`, { redirect: "manual", headers });
  // Next 16 answers an RSC request without its `_rsc` cache-buster with a 307 to `?_rsc`; follow it (same origin,
  // same headers) the way the client router does.
  for (let hops = 0; headers.RSC && r.status === 307 && hops < 3; hops++) {
    const to = new URL(r.headers.get("location") ?? "", `http://127.0.0.1:${APP_PORT}${path}`);
    if (to.origin !== `http://127.0.0.1:${APP_PORT}`) break;
    r = await fetch(to, { redirect: "manual", headers });
  }
  const type = r.headers.get("content-type") ?? "";
  const text = type.startsWith("image/") ? "" : await r.text();
  return { status: r.status, type, text };
}
const has = (text, marker) => text.includes(marker);

let failures = 0;
const expect = (label, cond, detail) => { console.log(`${cond ? "ok  " : "FAIL"} ${label}${detail ? `  (${detail})` : ""}`); if (!cond) failures++; };

async function publicChecks(label) {
  const feed = await get("/podcast/feed.xml");
  expect(`${label}: /podcast/feed.xml is 200 RSS with no gate`, feed.status === 200 && /<rss [^>]*version="2.0"/.test(feed.text) && !GATE_HTML.test(feed.text), `HTTP ${feed.status} ${feed.type}`);
  for (const p of ["/podcast/cover-600.png", "/podcast/cover-3000.png"]) {
    const c = await get(p);
    expect(`${label}: ${p} is 200`, c.status === 200 && c.type.startsWith("image/"), `HTTP ${c.status} ${c.type}`);
  }
  const direct = await get("/_faraday-gate");
  const spoof = await get("/_faraday-gate", { "x-tf-gate-view": "request", "x-tf-gate-email": "spoof%40example.com" });
  expect(`${label}: /_faraday-gate on its own is 404, spoofed header or not`, direct.status === 404 && spoof.status === 404 && !GATE_HTML.test(spoof.text), `HTTP ${direct.status}/${spoof.status}`);
}

async function gatedChecks(label, routes, headers = {}) {
  for (const r of routes) {
    const html = await get(r.path, headers);
    const rsc = await get(r.path, { ...headers, RSC: "1" });
    expect(`${label}: GET ${r.path} shows the gate, no page marker`, html.status === 200 && GATE_HTML.test(html.text) && !has(html.text, r.marker), `HTTP ${html.status}, marker ${has(html.text, r.marker) ? "LEAKED" : "absent"}`);
    expect(`${label}: RSC ${r.path} carries the gate, no page marker`, rsc.status === 200 && GATE_RSC.test(rsc.text) && !has(rsc.text, r.marker), `HTTP ${rsc.status} ${rsc.type}, marker ${has(rsc.text, r.marker) ? "LEAKED" : "absent"}`);
  }
}

if (!process.argv.includes("--no-build")) {
  console.log("building (next build) against the mock Supabase URL…");
  let b = spawnSync("node_modules/.bin/next", ["build"], { env: BUILD_ENV, stdio: "inherit" });
  if (b.status !== 0) {
    console.log("next build failed once; retrying (a first build sometimes exits 1 on a transient notice)");
    b = spawnSync("node_modules/.bin/next", ["build"], { env: BUILD_ENV, stdio: "inherit" });
  }
  if (b.status !== 0) { console.error("next build failed"); process.exit(1); }
}

await new Promise((r) => mock.listen(MOCK_PORT, "127.0.0.1", r));
try {
  // 1. invite, no grant, magic-word wall not configured: every gated page is refused before it renders.
  mode = "invite";
  let app = await startApp();
  try {
    await gatedChecks("invite", ROUTES);
    await publicChecks("invite");
  } finally { app.stop(); await sleep(1500); }

  // 2. invite with the magic-word wall on: the wall answers first; past it, the gate.
  app = await startApp({ TF_ACCESS_KEY: ACCESS_KEY });
  try {
    for (const r of ROUTES.filter((x) => x.wall)) {
      const locked = await get(r.path);
      expect(`wall: GET ${r.path} without the word shows the locked form, not the gate`, locked.status === 200 && LOCKED.test(locked.text) && !GATE_HTML.test(locked.text), `HTTP ${locked.status}`);
    }
    const cookie = `tf_access=${createHash("sha256").update(ACCESS_KEY).digest("hex")}`;
    await gatedChecks("wall passed + invite", ROUTES.filter((x) => x.wall), { cookie });
    for (const p of ["/api/ask", "/api/interview", "/api/interview/voice"]) {
      const api = await fetch(`http://127.0.0.1:${APP_PORT}${p}`, { method: "POST", headers: { cookie, "Content-Type": "application/json" }, body: "{}" });
      expect(`wall passed + invite: POST ${p} keeps its own 403 denial`, api.status === 403, `HTTP ${api.status}`);
    }
  } finally { app.stop(); await sleep(1500); }

  // 3. open: nothing is gated, every page renders as before.
  mode = "open";
  app = await startApp();
  try {
    for (const r of ROUTES) {
      const html = await get(r.path);
      const rsc = await get(r.path, { RSC: "1" });
      expect(`open: GET ${r.path} renders the page, no gate`, html.status === 200 && has(html.text, r.marker) && !GATE_HTML.test(html.text), `HTTP ${html.status}`);
      expect(`open: RSC ${r.path} carries the page, no gate`, rsc.status === 200 && has(rsc.text, r.marker) && !GATE_RSC.test(rsc.text), `HTTP ${rsc.status}`);
    }
    await publicChecks("open");
  } finally { app.stop(); await sleep(1500); }
} finally {
  mock.close();
}
console.log(failures ? `${failures} check(s) failed` : "all checks passed");
process.exit(failures ? 1 : 0);
