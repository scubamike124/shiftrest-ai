// A paid AI call just finished (or was refused). The allowance meter listens and
// re-reads the server's number instead of guessing from the client.
export const AI_USAGE_EVENT = "rp:ai-used";

export function notifyAIUsage(): void {
  if (typeof window === "undefined") return;
  try {
    window.dispatchEvent(new Event(AI_USAGE_EVENT));
  } catch {
    /* an event the meter misses is only a stale-for-a-minute meter, never a failure */
  }
}
