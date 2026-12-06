/**
 * The vendored Faraday gate page with ThoughtForge's props (FDY-414). One place, so the proxy's gate route
 * (app/%5Ffaraday-gate, FDY-591) and the layout boundary (FaradayGateBoundary) render exactly the same page.
 */
import GatePage from "@/lib/faraday-gate/ui/GatePage";
import type { GateView } from "@/lib/faraday-gate/core";
import { TF_GATE_APP, TF_GATE_APP_NAME, TF_GATE_COPY, TF_GATE_PRIVACY_URL, TF_GATE_TERMS_URL } from "@/src/lib/faradayGate";

export function TfGatePage({ view, email }: { view: GateView; email: string | null }) {
  return (
    <GatePage
      app={TF_GATE_APP}
      appName={TF_GATE_APP_NAME}
      copy={TF_GATE_COPY}
      view={view}
      email={email}
      termsUrl={TF_GATE_TERMS_URL}
      privacyUrl={TF_GATE_PRIVACY_URL}
    />
  );
}
