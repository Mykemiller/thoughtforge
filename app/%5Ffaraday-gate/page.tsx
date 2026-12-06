/**
 * FDY-591 (ADM-1.7i): the internal Faraday gate route, served at /_faraday-gate (the `%5F` folder name is how the
 * App Router makes a URL segment that starts with `_`; a plain `_` folder is private and unroutable).
 *
 * proxy.ts rewrites a refused request here BEFORE the product route renders, so none of that route's server
 * components run and nothing of it reaches the visitor. The proxy passes the view (and the signed-in email, when
 * known) in request headers it sets itself; it strips any client copy of them on every path it sees, this one
 * included. A request that arrives with no gate view (a direct visit) is a 404.
 */
import type { Metadata } from "next";
import { headers } from "next/headers";
import { notFound } from "next/navigation";
import { TfGatePage } from "@/src/components/gate/TfGatePage";
import { TF_GATE_APP_NAME } from "@/src/lib/faradayGate";
import { GATE_EMAIL_HEADER, GATE_VIEW_HEADER, decodeGateEmail, parseGateView } from "@/src/lib/faradayGateProxy";

export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: TF_GATE_APP_NAME,
  robots: { index: false, follow: false },
};

export default async function FaradayGateRoute() {
  const h = await headers();
  const view = parseGateView(h.get(GATE_VIEW_HEADER));
  if (!view) notFound();
  return <TfGatePage view={view} email={decodeGateEmail(h.get(GATE_EMAIL_HEADER))} />;
}
