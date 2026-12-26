import type { LiveEngine } from "./live-pricing";

/** The voice of the Companion, chosen by the owner (2026-12-26): OpenAI directly. The lab page still knows both. */
export const LIVE_ENGINE: LiveEngine = "direct";

/**
 * THE SWITCH for customers, off: they keep the voice they have. It is turned on together with the consent
 * and privacy text for live conversations, in one change (branch claude/restpilot-voice-on-2026-12-25).
 */
export const LIVE_VOICE_OPEN: boolean = false;

/** Accounts with the tester or admin role, and nobody else (the lab gate, api/lab-gate.server.ts). */
export async function mayUseLiveVoice(request: Request): Promise<boolean> {
  const { requireLabAccess } = await import("@/lib/api/lab-gate.server");
  return (await requireLabAccess(request)) === null;
}
