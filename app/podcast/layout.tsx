import type { ReactNode } from "react";
import { FaradayGateBoundary } from "@/src/components/gate/FaradayGateBoundary";

/**
 * Faraday beta access gate (FDY-414) for the Panel Podcast pages. /podcast/feed.xml is a route handler, which
 * layouts do not wrap, so the RSS feed stays public for podcast apps. FDY-433 (ADM-1.7h) keeps it that way in every
 * gate mode: do not turn feed.xml into a page, and keep it (and the cover art) in TF_GATE_PUBLIC_PATHS
 * (src/lib/faradayGate.ts), which proxy.ts passes through untouched (src/lib/faradayGateCarveout.test.ts checks this).
 * FDY-591: proxy.ts now makes the gate decision for /podcast before this layout renders; this boundary stays as
 * defense in depth.
 */
export default function PodcastLayout({ children }: { children: ReactNode }) {
  return <FaradayGateBoundary>{children}</FaradayGateBoundary>;
}
