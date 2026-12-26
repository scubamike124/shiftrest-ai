import type { LiveEngine } from "./live-pricing";

/** The voice of the Companion, chosen by the owner (2026-12-26): OpenAI directly. The lab page still knows both. */
export const LIVE_ENGINE: LiveEngine = "direct";

/** Accounts with the tester or admin role, and nobody else (the lab gate, api/lab-gate.server.ts). */
export async function mayUseLiveVoice(request: Request): Promise<boolean> {
  const { requireLabAccess } = await import("@/lib/api/lab-gate.server");
  return (await requireLabAccess(request)) === null;
}
