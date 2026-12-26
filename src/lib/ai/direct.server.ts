/**
 * When the Lovable AI Gateway cannot answer (its credits are used up, it refuses our key, it is down), the
 * same request goes to OpenAI with our own key. SERVER ONLY.
 *
 * On 2026-12-26 the shared credits ran out and typed coaching, speech input and speech output stopped for
 * everybody. The callers have done all their checks before (sign-in, AI permission, rate limit, the
 * account's allowance), and record the usage afterwards as always: nothing here replaces them. On top of
 * them all accounts together share FALLBACK_DAILY_USD in any 24 hours. Each request is booked first, at
 * its estimated price, as one row in ai_log without tokens (so that it does not count twice against the
 * account's allowance); what cannot be booked or summed up is not sent.
 */
import type { SupabaseClient } from "@supabase/supabase-js";

/** PROPOSED; the owner approves it. About 450 spoken questions with their answers. */
export const FALLBACK_DAILY_USD = 2;
export const FALLBACK_INTENT = "ai_fallback";

/** Estimated prices, https://developers.openai.com/api/docs/pricing (read 2026-12-26). */
export const DIRECT_USD = {
  /** gpt-4o-mini-tts: about 900 characters and USD 0.015 a minute. */
  speech: (chars: number) => chars * 0.000017,
  /** gpt-4.1-mini: USD 0.40 and 1.60 per million tokens; an answer has 400 or, without a limit, 800. */
  chat: (chars: number, limited: boolean) =>
    (chars / 4) * 0.0000004 + (limited ? 400 : 800) * 0.0000016,
  /** gpt-4o-mini-transcribe: USD 0.003 a minute; 16 kHz WAV, 32,000 bytes a second. */
  transcription: (bytes: number) => Math.max(0.0001, (bytes / 32_000 / 60) * 0.003),
};

/** Writes as fast as the model it stands in for, and does not think first. */
export const DIRECT_CHAT_MODEL = "gpt-4.1-mini";

const api = () => process.env.OPENAI_BASE_URL ?? "https://api.openai.com/v1";
/** After "no credits" the gateway is not asked again for this long, so that nobody waits for it. */
const CREDITS_PAUSE_MS = 60_000;
const WINDOW_MS = 24 * 3_600_000;
/** The sum is read again after this long; in between this server adds what it books itself. */
const SUM_MS = 20_000;
const PAGE = 1000;
const MAX_PAGES = 5;

let creditsOutUntil = 0;
let sum: { usd: number; at: number } | null = null;
/** Test hook. */
export function resetFallback(): void {
  creditsOutUntil = 0;
  sum = null;
}

/** Its credits, our key at the gateway, or the gateway itself: not something this request has done wrong. */
export const gatewayIsDown = (status: number) =>
  status === 401 || status === 402 || status === 403 || status >= 500;

async function spent(admin: SupabaseClient): Promise<number> {
  if (sum && Date.now() - sum.at < SUM_MS) return sum.usd;
  let usd = 0;
  for (let page = 0; ; page++) {
    if (page === MAX_PAGES) throw new Error("fallback_sum_too_long");
    const { data, error } = await admin
      .from("ai_log")
      .select("error")
      .eq("intent", FALLBACK_INTENT)
      .gt("created_at", new Date(Date.now() - WINDOW_MS).toISOString())
      .order("created_at", { ascending: true })
      .range(page * PAGE, page * PAGE + PAGE - 1);
    if (error || !data) throw new Error("fallback_sum_unknown");
    for (const r of data as { error: string | null }[]) {
      const x = (JSON.parse(r.error ?? "{}") as { usd?: unknown }).usd;
      if (typeof x !== "number" || !(x >= 0)) throw new Error("fallback_sum_unknown");
      usd += x;
    }
    if (data.length < PAGE) break;
  }
  sum = { usd, at: Date.now() };
  return usd;
}

/** Books the request; false when the day's money is used up or it cannot be known. */
async function book(userId: string, model: string, usd: number): Promise<boolean> {
  try {
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const admin = supabaseAdmin as unknown as SupabaseClient;
    if ((await spent(admin)) + usd > FALLBACK_DAILY_USD) {
      const { notifyOwnerAsync } = await import("@/lib/ops/alert.server");
      notifyOwnerAsync({
        severity: "critical",
        service: "ai",
        message: "fallback_daily_limit_reached",
        meta: { usd: FALLBACK_DAILY_USD },
      });
      return false;
    }
    const { error } = await admin.from("ai_log").insert({
      user_id: userId,
      intent: FALLBACK_INTENT,
      model,
      prompt_tokens: 0,
      completion_tokens: 0,
      latency_ms: 0,
      status: "ok",
      error: JSON.stringify({ usd: Number(usd.toFixed(6)) }),
    } as never);
    if (error) return false;
    if (sum) sum.usd += usd;
    return true;
  } catch (e) {
    console.error("[fallback] not booked", e instanceof Error ? e.message : "");
    return false;
  }
}

export type Fallback = {
  userId: string;
  /** What is asked for, for the alert: "stt", "tts", "ai". */
  service: string;
  model: string;
  /** Estimated price of the request. */
  usd: number;
  /** The request to OpenAI, ready to be sent; `path` is relative to the API. */
  path: string;
  body: BodyInit;
  signal?: AbortSignal;
  /** The gateway must begin to answer within this time. */
  gatewayMs?: number;
};

/**
 * Asks the gateway, and OpenAI when the gateway is down. `direct` says who has answered. When OpenAI cannot
 * answer either, the gateway's own failure comes back, as it would without all this.
 */
export async function gatewayOrDirect(
  gateway: (signal: AbortSignal | undefined) => Promise<Response>,
  f: Fallback,
): Promise<{ res: Response; direct: boolean }> {
  const key = process.env.OPENAI_API_KEY;
  if (!key) return { res: await gateway(f.signal), direct: false };
  let failed: Response | null = null;
  let thrown: unknown = null;
  if (Date.now() >= creditsOutUntil) {
    // Only the wait for the beginning is bounded; the answer itself may take as long as it takes.
    const late = new AbortController();
    const timer = f.gatewayMs ? setTimeout(() => late.abort(), f.gatewayMs) : undefined;
    try {
      const signal = f.signal ? AbortSignal.any([f.signal, late.signal]) : late.signal;
      const res = await gateway(signal);
      if (!gatewayIsDown(res.status)) return { res, direct: false };
      failed = res;
      if (res.status === 402) creditsOutUntil = Date.now() + CREDITS_PAUSE_MS;
    } catch (e) {
      if (f.signal?.aborted) throw e; // the caller has given up
      thrown = e;
    } finally {
      clearTimeout(timer);
    }
    const { notifyOwnerAsync } = await import("@/lib/ops/alert.server");
    const credits = failed?.status === 402;
    notifyOwnerAsync({
      severity: credits ? "critical" : "error",
      service: f.service,
      message: credits ? "credits_exhausted" : "gateway_down",
      meta: { status: failed?.status ?? null, fallback: "openai" },
    });
  }
  if (await book(f.userId, f.model, f.usd)) {
    try {
      const res = await fetch(`${api()}${f.path}`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${key}`,
          ...(typeof f.body === "string" ? { "Content-Type": "application/json" } : {}),
        },
        body: f.body,
        signal: f.signal,
      });
      if (res.ok) {
        void failed?.body?.cancel().catch(() => undefined);
        return { res, direct: true };
      }
      console.error("[fallback] refused", f.service, res.status);
      void res.body?.cancel().catch(() => undefined);
    } catch (e) {
      if (f.signal?.aborted) throw e;
      console.error("[fallback] failed", f.service);
    }
  }
  if (failed) return { res: failed, direct: false };
  if (thrown) throw thrown;
  // The gateway was not asked, and OpenAI could not answer: now it is.
  return { res: await gateway(f.signal), direct: false };
}
