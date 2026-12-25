/**
 * One hard limit for every real voice call there ever is, the voice check and the testers' Companion
 * together, whoever makes them: BUDGET_USD. SERVER ONLY.
 *
 * Each call is one row in ai_log whose `error` column holds numbers as JSON, `usd` among them. The most a
 * call can cost is written before it starts and corrected when it has ended, so what is never corrected
 * stays counted at the most.
 */
import type { SupabaseClient } from "@supabase/supabase-js";

export const BUDGET_USD = 1;
export const CHECK_CALL_INTENT = "voice_check_call";
export const LIVE_VOICE_INTENT = "live_voice";

/** Dollars booked by all calls so far. Throws when it cannot be read; then nothing may start. */
export async function spentUsd(admin: Pick<SupabaseClient, "from">): Promise<number> {
  const { data, error } = await admin
    .from("ai_log")
    .select("error")
    .in("intent", [CHECK_CALL_INTENT, LIVE_VOICE_INTENT])
    .limit(1000);
  if (error || !data || data.length >= 1000) throw new Error("budget_unknown");
  return (data as { error: string | null }[]).reduce((n, r) => {
    const usd = (JSON.parse(r.error ?? "{}") as { usd?: unknown }).usd;
    if (typeof usd !== "number" || !Number.isFinite(usd) || usd < 0)
      throw new Error("budget_unknown");
    return n + usd;
  }, 0);
}
