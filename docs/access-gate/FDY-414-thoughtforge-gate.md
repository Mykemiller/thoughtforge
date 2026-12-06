# FDY-414 (ADM-1.7) — Faraday beta access gate in ThoughtForge

ThoughtForge now carries the shared Faraday beta gate as an **additional** layer on top of the existing
magic-word wall. Access key: **`thoughtforge`**. App name on the gate page: **ThoughtForge Panel**.

## Nothing changes on merge
`estate_entitled(p_email, 'thoughtforge')` is seeded in mode **`open`**. In open mode the gate passes through
without looking up any identity, so every page renders exactly as before.

Until the estate migration is applied, `estate_entitled` does not exist and the mode probe returns reason
`error`. **That passes through** (ThoughtForge stays open) unless `FARADAY_GATE_ENFORCE=1`, in which case it
fails closed and shows "ThoughtForge Panel is unavailable right now". Missing or wrong Supabase config is
treated the same way. Once the probe succeeds, every later failure (for example the per-email check timing
out) fails closed, as the package intends. A probe answer of `unknown_app` is a real database answer, not a
probe error, so it closes the gate even without the flag.

## What is gated
| Surface | How |
|---|---|
| `/ask` | `proxy.ts` (FDY-591, before render) + `app/ask/layout.tsx` → `FaradayGateBoundary behindMagicWord` |
| `/interview`, `/interview/[slug]` | `proxy.ts` (FDY-591) + `app/interview/layout.tsx` → `FaradayGateBoundary behindMagicWord` |
| `/podcast`, `/podcast/[episode_id]` (Panel Podcast) | `proxy.ts` (FDY-591) + `app/podcast/layout.tsx` → `FaradayGateBoundary` |
| `POST /api/ask`, `POST /api/interview`, `GET`/`POST /api/interview/voice` | `tfGateApiDenial(req)` at the top of each handler: 403 JSON when denied, no-op otherwise |

**Not gated:** the landing page `/`, `/panel` and `/panel/[slug]` (the panelists are public), `/sitemap.xml`,
static assets, `/api/health`, `/api/panel` (Live Agent bridge, has its own bearer token), `/api/email/*`, and
`/podcast/feed.xml` (a route handler: layouts do not wrap it, and podcast apps cannot sign in). ThoughtForge has
no legal pages of its own; the gate page links to the Faraday master Terms and Privacy on
`www.faraday-intelligence.ai`.

## Order of the two walls
1. **Magic-word wall, unchanged** (`proxy.ts` + `src/lib/access.ts`: `TF_ACCESS_KEY`, cookie `tf_access`).
   It still runs first on `/ask`, `/interview`, `/api/ask`, `/api/interview`, `/api/health`.
2. **Faraday gate.** When the wall has locked a request (`x-tf-locked: 1`), the page renders its own
   magic-word form and the gate steps aside; once the wall is passed, the gate applies. The header is only
   honoured on the two wall surfaces, where it can only ever produce the locked form, so spoofing it gains
   nothing. `/podcast` ignores it.

Verified locally against `next start`: with `FARADAY_GATE_ENFORCE=1` and no Supabase env, `/ask`, `/interview`,
`/interview/<slug>` and `/podcast` show the gate, `/`, `/panel` and `/podcast/feed.xml` do not, and `/api/ask`
answers 403; with `TF_ACCESS_KEY` set, a locked `/ask` still shows the magic-word form; without the flag every
surface renders normally.

## FDY-591: the decision runs before any route renders
A layout and its page render in parallel in the App Router, so when only the layout returned the gate, the page's
server component still ran and its RSC payload reached the refused visitor (reproduced locally: every gated page's
own text was in both the HTML and the `RSC: 1` response). `proxy.ts` now runs `tfGateDecision` (unchanged policy)
after the magic-word wall, for the three page surfaces above, and rewrites a refusal to the internal route
`/_faraday-gate` (`app/%5Ffaraday-gate/page.tsx`). The view and email travel in request headers the proxy sets
(`x-tf-gate-view`, `x-tf-gate-email`); a client copy is stripped on every path the proxy sees, and the gate route
alone (no view header) is a 404. The feed and cover art (`TF_GATE_PUBLIC_PATHS`) return before any of this. API
routes keep `tfGateApiDenial`; the layouts keep `FaradayGateBoundary` as defense in depth. Tests:
`src/lib/faradayGateProxy.test.ts`; end to end: `npm run smoke:gate`.

## Identity
ThoughtForge has no email sign-in, so the only identity source is the **gate's own Supabase Auth email
one-time code**: the user types their email on the gate page, receives a code, types it in, and the gate sets
the httpOnly cookie **`fgate_at`** (one hour). It is separate from `tf_access`; neither cookie affects the
other. Endpoints: `POST /api/faraday-gate/{code,verify,request,signout}` (`app/api/faraday-gate/[action]/route.ts`,
same-origin only, not behind the magic word so the gate on `/podcast` can reach it).

## Env
| Name | Status | Used for |
|---|---|---|
| `NEXT_PUBLIC_SUPABASE_URL` | existing | project URL; must name `ycadmmngkdhvpcsrcuaq` (the decoy `xgbpmlkanxewtfizloay` is refused) |
| `SUPABASE_SERVICE_ROLE_KEY` | existing | `estate_entitled`, `estate_access_request`, verifying the gate cookie (server only) |
| `NEXT_PUBLIC_SUPABASE_ANON_KEY` | existing | sending and verifying the email one-time code |
| `FARADAY_GATE_ENFORCE` | **new, optional** | `"1"` = fail closed when the mode probe errors. Leave unset until the estate migration is live. |

## Files
- `lib/faraday-gate/` — vendored byte-identical from `Mykemiller/faraday-workbench/packages/faraday-gate/`
  (VERSION 1.0.0). **Never edit.** `MANIFEST.sha256` pins every file; `src/lib/faradayGateVendor.test.ts` fails
  on drift (and compares against the canonical package when `../faraday-workbench` is checked out). ESLint
  ignores this directory; TypeScript still checks it (`allowImportingTsExtensions` added to `tsconfig.json`,
  safe because `noEmit` is already true).
- `src/lib/faradayGate.ts` — the ThoughtForge wrapper (config, enforce flag, decision, API helper).
- `src/components/gate/FaradayGateBoundary.tsx` — the server boundary the three layouts use.
- Tests: `src/lib/faradayGate.test.ts` (wrapper logic), `src/lib/faradayGateVendor.test.ts` (manifest identity,
  GatePage render under React 19).

## Myke checks (one-time)
- **Supabase Auth email template contains `{{ .Token }}`** (Authentication → Email Templates: **Magic Link**, and **Confirm signup**, which a first-time address receives because the gate sends codes with `create_user: true`).
  Without it the email carries only a link and the typed-code sign-in cannot work.
- Gate copy `lib/faraday-gate/gate-copy/thoughtforge.json` is `status: "draft"`, so the gate shows neutral text.
  Approving it is a change to the canonical package, then a re-vendor.
- Decide whether the public RSS feed (`/podcast/feed.xml`) should stay open when the gate moves to invite mode.

## Known limits
- Before the migration lands, every request to a gated surface makes one `estate_entitled` call that 404s (error
  answers are never cached by the package). It is fast, but it is per request.
- The package's neutral draft text reads "Request demo access, or join the waitlist" even in waitlist view, where
  no demo button is shown. That is canonical copy, not changed here.
