import type { LiveEngine } from "./live-pricing";

/** The voice of the Companion, chosen by the owner (2026-12-26): OpenAI directly. The lab page still knows both. */
export const LIVE_ENGINE: LiveEngine = "direct";

/**
 * THE SWITCH. false: customers keep the voice they have (routes/companion.tsx), and only accounts with
 * the tester or admin role get the live voice (the lab gate, api/lab-gate.server.ts). Turn it on
 * together with the consent and privacy text for live conversations, in one change.
 */
export const LIVE_VOICE_OPEN: boolean = true;

export async function mayUseLiveVoice(
  request: Request,
): Promise<{ allowed: boolean; test: boolean }> {
  const { requireLabAccess } = await import("@/lib/api/lab-gate.server");
  const test = (await requireLabAccess(request)) === null;
  return { allowed: LIVE_VOICE_OPEN || test, test };
}
