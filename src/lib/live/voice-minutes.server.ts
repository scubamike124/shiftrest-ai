/**
 * A tester's call in the books: one row in ai_log (intent live_voice). Its latency_ms is the time booked so
 * far: always the running block in advance, and the connected time once the call is over. Its money counts
 * against the one limit of all real voice calls (voice-money.server.ts). The rows carry no tokens, so
 * talking never reduces the allowance for typed coaching, and never a word that was said. SERVER ONLY.
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import { LIVE_LIMITS, VOICE_MINUTES, type LiveEngine } from "./live-pricing";
import { BUDGET_USD, LIVE_VOICE_INTENT, spentUsd } from "./voice-money.server";

export { LIVE_VOICE_INTENT };
const WINDOW_MS = 30 * 24 * 3_600_000;

export type VoiceTime = { seconds: number; limit: "minutes" };

/** Seconds left in these 30 days. Throws when it cannot be known (the caller then starts nothing). */
export async function voiceTimeLeft(
  admin: SupabaseClient,
  userId: string,
  now = Date.now(),
): Promise<VoiceTime> {
  const { data, error } = await admin
    .from("ai_log")
    .select("latency_ms")
    .eq("user_id", userId)
    .eq("intent", LIVE_VOICE_INTENT)
    .gt("created_at", new Date(now - WINDOW_MS).toISOString())
    .gt("latency_ms", 0)
    .limit(1000);
  if (error || !data || data.length >= 1000) throw new Error("voice_minutes_unavailable");
  const used = (data as { latency_ms: number }[]).reduce((n, r) => n + r.latency_ms, 0) / 1000;
  return {
    seconds: Math.max(0, Math.floor(VOICE_MINUTES.tester * 60 - used)),
    limit: "minutes",
  };
}

/** A call that was not heard of for this long is over (a server that stopped in the middle of it). */
const OPEN_MS = 120_000;
/** The last talk may be ending this very moment: look again before saying no. */
const BUSY_TRIES = 4;
const BUSY_WAIT_MS = 500;

export type VoiceCall = {
  id: string;
  /** Seconds booked for the first block. */
  firstSeconds: number;
  /**
   * The whole call so far: seconds and dollars, always ahead of what is really used; `over` closes it with
   * the real figures and the measured numbers. "budget": the money limit does not allow it, and nothing is
   * changed. Throws when it cannot be saved.
   */
  book(
    seconds: number,
    usd: number,
    over: boolean,
    facts?: Record<string, unknown>,
  ): Promise<"saved" | "budget">;
};

/**
 * Books the first block and makes sure that it is the account's only call and that the money allows it.
 * Written first and looked at afterwards, so of two starts at the same moment each sees the other.
 */
export async function openVoiceCall(
  admin: SupabaseClient,
  userId: string,
  engine: LiveEngine,
  model: string,
  firstUsd: number,
): Promise<VoiceCall | "busy" | "minutes" | "budget"> {
  const time = await voiceTimeLeft(admin, userId);
  if (time.seconds < LIVE_LIMITS.SHORTEST_CALL_SECONDS) return "minutes";
  const id = crypto.randomUUID();
  const firstSeconds = Math.min(LIVE_LIMITS.BLOCK_SECONDS, time.seconds);
  const row = (seconds: number, usd: number, over: boolean, facts = {}) => ({
    latency_ms: Math.round(seconds * 1000),
    status: over ? "ok" : "open",
    error: JSON.stringify({
      engine,
      usd: Number(usd.toFixed(6)),
      ...(over ? facts : { until: Date.now() + OPEN_MS }),
    }),
  });
  const save = async (values: ReturnType<typeof row>) => {
    for (let i = 0; i < 2; i++) {
      const { data, error } = await admin
        .from("ai_log")
        .update(values as never)
        .eq("id", id)
        .select("id");
      if (!error && data?.length === 1) return;
    }
    throw new Error("voice_call_not_saved");
  };
  let saved = row(firstSeconds, firstUsd, false);
  const { error } = await admin.from("ai_log").insert({
    id,
    user_id: userId,
    intent: LIVE_VOICE_INTENT,
    model,
    prompt_tokens: 0,
    completion_tokens: 0,
    ...saved,
  } as never);
  if (error) throw new Error("voice_call_not_saved");

  // One after the other, and nothing after the end.
  let last: Promise<"saved" | "budget"> = Promise.resolve("saved");
  let closed = false;
  const book: VoiceCall["book"] = (seconds, usd, over, facts) => {
    if (closed) return last;
    closed = over;
    last = last
      .catch(() => "saved" as const)
      .then(async () => {
        const before = saved;
        const next = row(seconds, usd, over, facts);
        await save(next);
        saved = next;
        if (over || (await spentUsd(admin)) <= BUDGET_USD) return "saved" as const;
        await save(before);
        saved = before;
        return "budget" as const;
      });
    return last;
  };

  try {
    if ((await spentUsd(admin)) > BUDGET_USD) {
      await book(0, 0, true, { refused: "budget" });
      return "budget";
    }
    for (let i = 0; i < BUSY_TRIES; i++) {
      if (i) await new Promise((r) => setTimeout(r, BUSY_WAIT_MS));
      const others = await admin
        .from("ai_log")
        .select("id,error")
        .eq("user_id", userId)
        .eq("intent", LIVE_VOICE_INTENT)
        .eq("status", "open")
        .limit(1000);
      if (others.error) throw new Error("voice_calls_unknown");
      const running = ((others.data ?? []) as { id: string; error: string | null }[]).some(
        (r) => r.id !== id && isOpen(r.error),
      );
      if (!running) return { id, firstSeconds, book };
    }
  } catch (e) {
    await book(0, 0, true, { refused: "unknown" }).catch(() => undefined);
    throw e;
  }
  await book(0, 0, true, { refused: "busy" });
  return "busy";
}

function isOpen(note: string | null): boolean {
  try {
    return (JSON.parse(note ?? "{}") as { until?: number }).until! > Date.now();
  } catch {
    return false;
  }
}
