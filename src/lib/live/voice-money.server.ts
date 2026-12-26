/**
 * One hard limit for every test call there ever is, the voice check and the Companion of testers and admins
 * together, whoever makes them: BUDGET_USD. Customers' talks have an intent of their own and are limited by
 * the minutes of their plan, and all of them together by CUSTOMER_DAILY_USD in any 24 hours. SERVER ONLY.
 *
 * Each call is one row in ai_log whose `error` column holds numbers as JSON, `usd` among them. The most a
 * call can cost is written before it starts and corrected when it has ended, so what is never corrected
 * stays counted at the most.
 */
import type { SupabaseClient } from "@supabase/supabase-js";

export const BUDGET_USD = 1;
/**
 * PROPOSED; the owner sets it. The most that the talks of all customers together may cost in any 24 hours;
 * at 0.10 a minute, the most a minute is counted for, that is 50 minutes. Then everybody has the usual voice.
 */
export const CUSTOMER_DAILY_USD = 5;
export const CHECK_CALL_INTENT = "voice_check_call";
/** A talk of a tester or admin, and of a customer. */
export const LIVE_VOICE_INTENT = "live_voice";
export const CUSTOMER_VOICE_INTENT = "voice_call";

type Row = { error: string | null };
const sumUsd = (rows: Row[]) =>
  rows.reduce((n, r) => {
    const usd = (JSON.parse(r.error ?? "{}") as { usd?: unknown }).usd;
    if (typeof usd !== "number" || !Number.isFinite(usd) || usd < 0)
      throw new Error("budget_unknown");
    return n + usd;
  }, 0);

/** Dollars booked by all test calls so far. Throws when it cannot be read; then nothing may start. */
export async function spentUsd(admin: Pick<SupabaseClient, "from">): Promise<number> {
  const { data, error } = await admin
    .from("ai_log")
    .select("error")
    .in("intent", [CHECK_CALL_INTENT, LIVE_VOICE_INTENT])
    .limit(1000);
  if (error || !data || data.length >= 1000) throw new Error("budget_unknown");
  return sumUsd(data as Row[]);
}

const PAGE = 1000;
/** Dollars booked by the talks of all customers in the last 24 hours. Throws like spentUsd. */
export async function customersSpentUsd(admin: Pick<SupabaseClient, "from">): Promise<number> {
  const since = new Date(Date.now() - 24 * 3_600_000).toISOString();
  let usd = 0;
  for (let page = 0; page < 10; page++) {
    const { data, error } = await admin
      .from("ai_log")
      .select("error")
      .eq("intent", CUSTOMER_VOICE_INTENT)
      .neq("model", "none") // ended before it began (endReportedCall): any number of them, and no money
      .gt("created_at", since)
      .order("created_at", { ascending: true })
      .order("id", { ascending: true })
      .range(page * PAGE, page * PAGE + PAGE - 1);
    if (error || !data) throw new Error("budget_unknown");
    usd += sumUsd(data as Row[]);
    if (data.length < PAGE) return usd;
  }
  throw new Error("budget_unknown");
}
