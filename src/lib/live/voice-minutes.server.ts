/**
 * Voice minutes: how long a customer may still talk, and what ends it.
 * One row in ai_log per charged block (intent live_voice, latency_ms = the seconds). The rows
 * carry no tokens, so talking never reduces the allowance for typed coaching. SERVER ONLY.
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import { getAppAccess } from "@/lib/entitlements/app-access.server";
import type { NoAccessReason } from "@/lib/entitlements/access-copy";
import { VOICE_MINUTES } from "./live-pricing";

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
    .limit(1000);
  if (error) throw new Error("voice_minutes_unavailable");
  const used = (data as { latency_ms: number }[]).reduce((n, r) => n + r.latency_ms, 0) / 1000;
  const minutes = Math.max(0, Math.floor(VOICE_MINUTES[plan] * 60 - used));
  const open =
    access.state === "free" ? Math.floor((Date.parse(access.endsAt) - now) / 1000) : Infinity;
  return open < minutes
    ? { seconds: Math.max(0, open), limit: "access", plan }
    : { seconds: minutes, limit: "minutes", plan };
}
