import type { LiveEngine } from "./live-pricing";

/** What a tester gets who has not chosen: the cheaper one, "Voice A" on the page. */
export const LIVE_ENGINE: LiveEngine = "direct";

/** Accounts with the tester or admin role, and nobody else (the lab gate, api/lab-gate.server.ts). */
export async function mayUseLiveVoice(request: Request): Promise<boolean> {
  const { requireLabAccess } = await import("@/lib/api/lab-gate.server");
  return (await requireLabAccess(request)) === null;
}
