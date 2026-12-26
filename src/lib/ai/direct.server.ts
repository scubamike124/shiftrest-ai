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

/** PROPOSED; the owner approves it. About 100 spoken questions with their answers. */
export const FALLBACK_DAILY_USD = 2;
export const FALLBACK_INTENT = "ai_fallback";

/**
 * What a request costs at most, https://developers.openai.com/api/docs/pricing (read 2026-12-26).
 * None of these models is on OpenAI's list of retiring ones.
 */
export const DIRECT_USD = {
  /** gpt-realtime-2.1-mini: USD 20 per million tokens of speech, 1,200 a minute of about 750 characters. */
  speech: (chars: number) => 0.001 + chars * 0.00004,
  /** gpt-6-luna: USD 0.10 and 0.50 per million tokens. */
  chat: (chars: number, maxTokens: number) => (chars / 3) * 0.0000001 + maxTokens * 0.0000005,
  /** gpt-transcribe: USD 0.0045 a minute. */
  transcription: (bytes: number, bytesPerSecond: number) =>
    Math.max(0.0001, (bytes / bytesPerSecond / 60) * 0.0045),
};

export const DIRECT_CHAT_MODEL = "gpt-6-luna";
export const DIRECT_STT_MODEL = "gpt-transcribe";
/** The longest answer when the request names no limit. */
export const DIRECT_CHAT_TOKENS = 4000;

/** Of a recording: what its WAV header says, at most our own 16 kHz; anything else as tightly compressed speech. */
export async function audioBytesPerSecond(file: Blob): Promise<number> {
  const head = new DataView(await file.slice(0, 32).arrayBuffer());
  const wav = head.byteLength === 32 && head.getUint32(0) === 0x52494646; // "RIFF"
  return wav ? Math.min(32_000, Math.max(2_000, head.getUint32(28, true))) : 2_000;
}

const api = () => process.env.OPENAI_BASE_URL ?? "https://api.openai.com/v1";
/** After "no credits" the gateway is not asked again for this long, so that nobody waits for it. */
const CREDITS_PAUSE_MS = 60_000;
/** After two failures of another kind in a row, not for this long. */
const DOWN_PAUSE_MS = 30_000;
const WINDOW_MS = 24 * 3_600_000;
/** The sum is read again after this long; in between this server adds what it books itself. */
const SUM_MS = 20_000;
const PAGE = 1000;
const MAX_PAGES = 5;

/** Without credits nothing at the gateway answers; another failure is one of a service ("tts", ...). */
let creditsOutUntil = 0;
const down = new Map<string, { failures: number; until: number }>();
/** What all servers have booked, as far as this one knows. */
let sum: { usd: number; at: number } | null = null;
let reading: Promise<number> | null = null;
/** What this server has taken from the sum since it started, and of that what is not a row yet. */
let taken = 0;
let unwritten = 0;
/** Test hook. */
export function resetFallback(): void {
  creditsOutUntil = taken = unwritten = 0;
  down.clear();
  sum = reading = null;
}

/** Its credits, our key at the gateway, or the gateway itself: not something this request has done wrong. */
export const gatewayIsDown = (status: number) =>
  status === 401 || status === 402 || status === 403 || status >= 500;

async function readSum(admin: SupabaseClient): Promise<number> {
  // What is booked here while the rows are read may or may not be among them: it is counted on top.
  const before = taken - unwritten;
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
  sum = { usd: usd + Math.max(0, taken - before), at: Date.now() };
  return usd;
}

function take(usd: number): void {
  taken += usd;
  if (sum) sum.usd += usd;
}

/** Books the request; false when the day's money is used up or it cannot be known. */
async function book(userId: string, model: string, usd: number): Promise<boolean> {
  const usedUp = async () => {
    const { notifyOwnerAsync } = await import("@/lib/ops/alert.server");
    notifyOwnerAsync({
      severity: "critical",
      service: "ai",
      message: "fallback_daily_limit_reached",
      meta: { usd: FALLBACK_DAILY_USD },
    });
    return false;
  };
  try {
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const admin = supabaseAdmin as unknown as SupabaseClient;
    if (!sum || Date.now() - sum.at >= SUM_MS)
      await (reading ??= readSum(admin).finally(() => (reading = null)));
    // Between this look and `take` nothing may wait: requests that run at the same time see each other.
    if (!sum || sum.usd + usd > FALLBACK_DAILY_USD) return await usedUp();
    take(usd);
    unwritten += usd;
    const id = crypto.randomUUID();
    let written = false;
    try {
      const { error } = await admin.from("ai_log").insert({
        id,
        user_id: userId,
        intent: FALLBACK_INTENT,
        model,
        prompt_tokens: 0,
        completion_tokens: 0,
        latency_ms: 0,
        status: "ok",
        error: JSON.stringify({ usd: Number(usd.toFixed(6)) }),
      } as never);
      written = !error;
    } finally {
      unwritten -= usd;
      if (!written) take(-usd);
    }
    if (!written) return false;
    // Other servers may have booked in the same moment. Now that our row stands, one of us sees the other.
    let fits = false;
    try {
      fits = (await readSum(admin)) <= FALLBACK_DAILY_USD;
    } finally {
      if (!fits) {
        // Not sent, so it costs nothing.
        const { error } = await admin.from("ai_log").delete().eq("id", id);
        if (!error) take(-usd);
      }
    }
    return fits || (await usedUp());
  } catch (e) {
    console.error("[fallback] not booked", e instanceof Error ? e.message : "");
    return false;
  }
}

/** One HTTP request to OpenAI; `path` is relative to the API. */
export const askOpenAI =
  (path: string, body: string | FormData): Fallback["direct"] =>
  (key, signal) =>
    fetch(`${api()}${path}`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${key}`,
        ...(typeof body === "string" ? { "Content-Type": "application/json" } : {}),
      },
      body,
      signal,
    });

export type Fallback = {
  userId: string;
  /** What is asked for, for the alert: "stt", "tts", "ai". */
  service: string;
  model: string;
  /** Estimated price of the request. */
  usd: number;
  /** Asks OpenAI. */
  direct: (key: string, signal: AbortSignal | undefined) => Promise<Response>;
  signal?: AbortSignal;
  /** Is this refusal the gateway's fault too? For a model whose request we have never seen accepted. */
  alsoDown?: (status: number) => boolean;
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
  const state = down.get(f.service) ?? { failures: 0, until: 0 };
  down.set(f.service, state);
  if (Date.now() >= Math.max(creditsOutUntil, state.until)) {
    // Only the wait for the beginning is bounded; the answer itself may take as long as it takes.
    const late = new AbortController();
    const timer = f.gatewayMs ? setTimeout(() => late.abort(), f.gatewayMs) : undefined;
    try {
      const signal = f.signal ? AbortSignal.any([f.signal, late.signal]) : late.signal;
      const res = await gateway(signal);
      if (!gatewayIsDown(res.status) && !f.alsoDown?.(res.status)) {
        state.failures = 0;
        return { res, direct: false };
      }
      failed = res;
    } catch (e) {
      if (f.signal?.aborted) throw e; // the caller has given up
      thrown = e;
    } finally {
      clearTimeout(timer);
    }
    const { notifyOwnerAsync } = await import("@/lib/ops/alert.server");
    const credits = failed?.status === 402;
    if (credits) creditsOutUntil = Date.now() + CREDITS_PAUSE_MS;
    // A refusal says nothing about the next request.
    else if ((!failed || gatewayIsDown(failed.status)) && ++state.failures >= 2)
      state.until = Date.now() + DOWN_PAUSE_MS;
    notifyOwnerAsync({
      severity: credits ? "critical" : "error",
      service: f.service,
      message: credits ? "credits_exhausted" : "gateway_down",
      meta: { status: failed?.status ?? null, fallback: "openai" },
    });
  }
  if (await book(f.userId, f.model, f.usd)) {
    try {
      const res = await f.direct(key, f.signal);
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
