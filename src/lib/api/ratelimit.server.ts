// Per-user server-side rate limiting for AI/TTS/STT endpoints.
//
// Backed by the `rate_limit_counter` Postgres table + `rate_limit_hit` RPC
// (see migration). Fixed-window counter, resolution `windowSec`. Uses the
// Supabase service role so the counter is authoritative and cannot be
// bypassed by the client.
//
// Failure mode: any DB/config error is logged but NEVER blocks the request.
// This limiter is a safety net on top of `has_ai_budget`, not a hard gate —
// if the counter itself fails we prefer to serve the user. A caller that opens a
// paid connection asks for `failClosed`: then it is refused (503) instead.

import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { AI_REFUSAL, RATE_LIMITED_MESSAGE } from "@/lib/ai/refusal";

let cached: SupabaseClient | null = null;
function admin(): SupabaseClient | null {
  if (cached) return cached;
  const url = process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) return null;
  cached = createClient(url, key, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  return cached;
}

export interface RateLimitOptions {
  /** Bucket namespace, e.g. "ai", "tts", "stt". */
  bucket: string;
  /** Max requests allowed inside the window. */
  limit: number;
  /** Window size in seconds. */
  windowSec: number;
  /** Refuse when the counter cannot be asked. */
  failClosed?: boolean;
}

const unknown = (opts: RateLimitOptions): Response | null =>
  opts.failClosed
    ? new Response(
        JSON.stringify({
          error: "Voice is temporarily unavailable. Please try again in a moment.",
          code: AI_REFUSAL.BUDGET_UNAVAILABLE,
          retryable: true,
        }),
        { status: 503, headers: { "Content-Type": "application/json" } },
      )
    : null;

/**
 * Check + increment. If the caller has exceeded `limit` within `windowSec`,
 * returns a 429 Response the caller MUST return immediately. Otherwise
 * returns null and the request proceeds.
 *
 * `identifier` should be the authenticated user id; for anonymous endpoints
 * pass the client IP or a similar stable per-caller key.
 */
export async function enforceRateLimit(
  identifier: string,
  opts: RateLimitOptions,
): Promise<Response | null> {
  const supa = admin();
  if (!supa) return unknown(opts); // fail-open on config gap

  const now = Date.now();
  const windowMs = opts.windowSec * 1000;
  const windowStartMs = Math.floor(now / windowMs) * windowMs;
  const windowStartIso = new Date(windowStartMs).toISOString();
  const bucketKey = `${opts.bucket}:${identifier}`;

  let count: number;
  try {
    const { data, error } = await supa.rpc("rate_limit_hit", {
      _bucket_key: bucketKey,
      _window_start: windowStartIso,
      _increment: 1,
    });
    if (error) {
      console.warn("[ratelimit] rpc error", opts.bucket, error.message);
      return unknown(opts);
    }
    count = typeof data === "number" ? data : Number(data);
  } catch (e) {
    console.warn("[ratelimit] rpc threw", opts.bucket, e);
    return unknown(opts);
  }

  if (!Number.isFinite(count)) return unknown(opts);
  if (count <= opts.limit) return null;

  const resetInSec = Math.max(1, Math.ceil((windowStartMs + windowMs - now) / 1000));
  return new Response(
    JSON.stringify({
      error: "rate_limited",
      // Stable machine-readable reason: clients choose their message from
      // this, so a short per-minute pause is never shown as the daily limit.
      code: AI_REFUSAL.RATE_LIMITED,
      message: RATE_LIMITED_MESSAGE,
      retry_after_seconds: resetInSec,
    }),
    {
      status: 429,
      headers: {
        "Content-Type": "application/json",
        "Retry-After": String(resetInSec),
        "X-RateLimit-Limit": String(opts.limit),
        "X-RateLimit-Remaining": "0",
        "X-RateLimit-Reset": String(Math.floor((windowStartMs + windowMs) / 1000)),
      },
    },
  );
}

/** Default limits keyed by endpoint family. Tuned to be generous for normal
 *  interactive use (a few requests per action, bursty typing) while stopping
 *  runaway automation that would burn the AI gateway budget. */
export const RATE_LIMITS = {
  ai: { bucket: "ai", limit: 20, windowSec: 60 } as const,
  tts: { bucket: "tts", limit: 30, windowSec: 60 } as const,
  stt: { bucket: "stt", limit: 30, windowSec: 60 } as const,
  // Live voice session mints: each one opens a paid OpenAI Realtime session.
  realtime: { bucket: "realtime", limit: 6, windowSec: 60 } as const,
  // Heartbeat/finish reports for a live voice session (~2/min when healthy).
  realtimeReport: { bucket: "realtime-report", limit: 12, windowSec: 60 } as const,
} satisfies Record<string, RateLimitOptions>;
