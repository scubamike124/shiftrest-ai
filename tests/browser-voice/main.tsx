// Mounts the REAL Companion page (src/routes/companion.tsx) with stand-ins for sign-in, the
// database and the router. Every /api/* request is answered by the Playwright script (run.mjs).
import * as React from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Toaster } from "sonner";
import { Route } from "@/routes/companion";
import { registerAIConsentApi, getAIConsentState } from "@/lib/ai/consent-client";
import { micDiag } from "@/lib/voice/mic-diagnostics";
import { voiceTiming, durationsOf } from "@/lib/companion/voice-timing";
import { peekSharedAudioContext } from "@/lib/voice/shared-audio-context";

declare global {
  interface Window {
    __rp: Record<string, unknown>;
  }
}
const consent = { granted: true, grantedAt: "2026-01-01T00:00:00Z" as string | null };
registerAIConsentApi({
  get: async () => ({ ...consent }) as never,
  set: async (input: { allow: boolean }) => {
    consent.granted = input.allow;
    consent.grantedAt = input.allow ? new Date().toISOString() : null;
    return { ...consent } as never;
  },
});
window.__rp = {
  consent,
  events: [] as unknown[],
  voiceTiming,
  durationsOf,
  ctxState: () => peekSharedAudioContext()?.state ?? null,
  ctx: () => peekSharedAudioContext(),
  consentState: () => getAIConsentState().status,
  micDiag,
};
const log = (type: string, detail?: unknown) =>
  (window.__rp.events as unknown[]).push({ t: performance.now(), type, detail });
for (const name of [
  "companion:voice-status",
  "companion:turn-ended",
  "companion:voice-unlocked",
  "companion:first-gesture",
  "companion:speaking-text",
  "companion:voice-degraded",
]) {
  window.addEventListener(name, (e) => log(name, (e as CustomEvent).detail));
}
const Page = (Route as unknown as { options: { component: React.ComponentType } }).options.component;
const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
createRoot(document.getElementById("root")!).render(
  <QueryClientProvider client={qc}>
    <Page />
    <Toaster />
  </QueryClientProvider>,
);
