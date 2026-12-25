import type { LiveEngine } from "./live-pricing";

/** The engine customers get; decided by cost and the ten-conversation check. */
export const LIVE_ENGINE: LiveEngine = "direct";

/**
 * THE SWITCH. false: customers keep the voice they have (routes/companion.tsx), and only accounts with
 * the tester or admin role get the live voice (the lab gate, api/lab-gate.server.ts). Turn it on
 * together with the consent and privacy text for live conversations, in one change.
 */
export const LIVE_VOICE_OPEN: boolean = false;

export async function mayUseLiveVoice(
  request: Request,
): Promise<{ allowed: boolean; test: boolean }> {
  const { requireLabAccess } = await import("@/lib/api/lab-gate.server");
  const test = (await requireLabAccess(request)) === null;
  return { allowed: LIVE_VOICE_OPEN || test, test };
}
