/**
 * Voice minutes: how long a customer may still talk, and what ends it.
 * One row in ai_log per call (intent live_voice). Its latency_ms is the time booked so far: always the
 * running block in advance, and the connected time once the call is over. The rows carry no tokens,
 * so talking never reduces the allowance for typed coaching. SERVER ONLY.
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import { getAppAccess } from "@/lib/entitlements/app-access.server";
import type { NoAccessReason } from "@/lib/entitlements/access-copy";
import { LIVE_LIMITS, VOICE_MINUTES } from "./live-pricing";

const PREMIUM_WINDOW_MS = 30 * 24 * 3_600_000;
export const LIVE_VOICE_INTENT = "live_voice";

export type VoiceTime = {
  seconds: number;
  /** What ends the talking: the minutes, or the free 24 hours (or Premium) themselves. */
  limit: "minutes" | "access";
  plan: "premium" | "free" | "none";
  /** Only with "none". */
  reason?: NoAccessReason;
};

/** Throws when it cannot be known (the caller then starts nothing). */
export async function voiceTimeLeft(
  admin: SupabaseClient,
  userId: string,
  now = Date.now(),
): Promise<VoiceTime> {
  const [access, tester] = await Promise.all([
    getAppAccess(admin, userId),
    admin.rpc("has_role", { _user_id: userId, _role: "tester" }),
  ]);
  if (tester.data === true)
    return { seconds: Number.MAX_SAFE_INTEGER, limit: "minutes", plan: "premium" };
  if (access.state === "none")
    return { seconds: 0, limit: "access", plan: "none", reason: access.reason };
  const plan = access.state;
  const since = access.state === "free" ? Date.parse(access.startedAt) : now - PREMIUM_WINDOW_MS;
  const { data, error } = await admin
    .from("ai_log")
    .select("latency_ms")
    .eq("user_id", userId)
    .eq("intent", LIVE_VOICE_INTENT)
    .gt("created_at", new Date(since).toISOString())
    .gt("latency_ms", 0)
    .limit(1000);
  if (error || !data || data.length >= 1000) throw new Error("voice_minutes_unavailable");
  const used = (data as { latency_ms: number }[]).reduce((n, r) => n + r.latency_ms, 0) / 1000;
  const minutes = Math.max(0, Math.floor(VOICE_MINUTES[plan] * 60 - used));
  const open =
    access.state === "free" ? Math.floor((Date.parse(access.endsAt) - now) / 1000) : Infinity;
  return open < minutes
    ? { seconds: Math.max(0, open), limit: "access", plan }
    : { seconds: minutes, limit: "minutes", plan };
}

/** A call that was not heard of for this long is over (a server that stopped in the middle of it). */
const OPEN_MS = 120_000;
/** The last talk may be ending this very moment: look again before saying no. */
const BUSY_TRIES = 4;
const BUSY_WAIT_MS = 500;

export type VoiceCall = {
  time: VoiceTime;
  /** Seconds booked for the first block. */
  firstSeconds: number;
  /** The whole call so far, in seconds; `over` closes it. Throws when it cannot be saved. */
  book(seconds: number, over: boolean): Promise<void>;
};

/**
 * Books the first block and makes sure that it is the account's only call. Written first and looked at
 * afterwards, so of two starts at the same moment each sees the other: at most one call can run.
 * null: another call is running. A `time` too short for a call comes back without a booking.
 */
export async function openVoiceCall(
  admin: SupabaseClient,
  userId: string,
  model: string,
): Promise<VoiceCall | { time: VoiceTime; firstSeconds: 0 } | null> {
  const time = await voiceTimeLeft(admin, userId);
  if (time.seconds < LIVE_LIMITS.SHORTEST_CALL_SECONDS) return { time, firstSeconds: 0 };
  const id = crypto.randomUUID();
  const firstSeconds = Math.min(LIVE_LIMITS.BLOCK_SECONDS, time.seconds);
  const open = () => ({ status: "open", error: JSON.stringify({ until: Date.now() + OPEN_MS }) });
  const write = async (seconds: number, over: boolean) => {
    const row = {
      latency_ms: Math.round(seconds * 1000),
      ...(over ? { status: "ok", error: null } : open()),
    };
    for (let i = 0; i < 2; i++) {
      const { data, error } = await admin
        .from("ai_log")
        .update(row as never)
        .eq("id", id)
        .select("id");
      if (!error && data?.length === 1) return;
    }
    throw new Error("voice_minutes_not_saved");
  };
  // One after the other, and nothing after the end.
  let last: Promise<void> = Promise.resolve();
  let closed = false;
  const book = (seconds: number, over: boolean): Promise<void> => {
    if (closed) return last;
    closed = over;
    const saved = last.catch(() => undefined).then(() => write(seconds, over));
    last = saved;
    return saved;
  };
  const { error } = await admin.from("ai_log").insert({
    id,
    user_id: userId,
    intent: LIVE_VOICE_INTENT,
    model,
    prompt_tokens: 0,
    completion_tokens: 0,
    latency_ms: firstSeconds * 1000,
    ...open(),
  } as never);
  if (error) throw new Error("voice_minutes_not_saved");
  try {
    for (let i = 0; i < BUSY_TRIES; i++) {
      if (i) await new Promise((r) => setTimeout(r, BUSY_WAIT_MS));
      const others = await admin
        .from("ai_log")
        .select("id,error")
        .eq("user_id", userId)
        .eq("intent", LIVE_VOICE_INTENT)
        .eq("status", "open")
        .limit(1000);
      if (others.error) throw new Error("voice_minutes_unavailable");
      const running = ((others.data ?? []) as { id: string; error: string | null }[]).some(
        (r) => r.id !== id && isOpen(r.error),
      );
      if (!running) return { time, firstSeconds, book };
    }
  } catch (e) {
    await book(0, true).catch(() => undefined);
    throw e;
  }
  await book(0, true);
  return null;
}

function isOpen(note: string | null): boolean {
  try {
    return (JSON.parse(note ?? "{}") as { until?: number }).until! > Date.now();
  } catch {
    return false;
  }
}
