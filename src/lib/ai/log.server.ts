/**
 * AI request logging + daily budget check.
 * Uses the service-role client because the orchestrator must write logs
 * regardless of the caller's RLS context.
 */
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { AI_REFUSAL, dailyLimitBody } from "./refusal";
import { appUsesFreeAllowance, checkFreeAllowance, loadNextFree } from "./allowance.server";

type LogRow = {
  reservation_id?: string;
  user_id: string;
  intent: string;
  model: string;
  prompt_tokens: number;
  completion_tokens: number;
  latency_ms: number;
  status: string;
  error?: string;
};

function serviceClient(): SupabaseClient | null {
  const url = process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) return null;
  return createClient(url, key, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
}

/** One server-created hold per provider call. The insert trigger consumes it
 * atomically. Unsettled calls release in finally, orphaned holds expire in SQL. */
export type BudgetHold = { units: number; id?: string; release?: () => Promise<void> };

/** Longest the retry (and its verification read) may keep the usage write, and so the stream close, waiting. */
export const LOG_RETRY_BUDGET_MS = 2000;

const BUDGET_TIMEOUT = Symbol("budget timeout");

export async function logAIRequest(
  admin: SupabaseClient,
  row: LogRow,
  hold?: BudgetHold,
): Promise<void> {
  // On an ambiguous DB failure leave the hold to expire rather than opening
  // the budget back up immediately after a successful provider call.
  if (hold) hold.release = undefined;
  const record = hold?.id ? { ...row, reservation_id: hold.id } : row;
  // The provider call has already happened and the hold is detached, so a lost row would
  // leave the usage unrecorded until the hold expires (10 minutes). Try once more before
  // giving up, within a short total budget so a slow database cannot hold the response open.
  // Safe against duplicates: if the first attempt did store the row, the retry either hits
  // the unique reservation index (23505) or, because the settle trigger runs first and the
  // hold is already consumed, raises "Missing AI reservation". The second case is accepted
  // only after a select confirms a row with this reservation_id exists.
  let failure: { code?: string; message?: string } | null = null;
  let deadline = 0;
  async function bounded<T>(work: PromiseLike<T>): Promise<T | typeof BUDGET_TIMEOUT> {
    const left = deadline - Date.now();
    if (left <= 0) return BUDGET_TIMEOUT;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        work,
        new Promise<typeof BUDGET_TIMEOUT>((resolve) => {
          timer = setTimeout(() => resolve(BUDGET_TIMEOUT), left);
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      let outcome: { error: { code?: string; message?: string } | null } | typeof BUDGET_TIMEOUT;
      if (attempt === 1) outcome = await admin.from("ai_log").insert(record);
      else outcome = await bounded(admin.from("ai_log").insert(record));
      if (outcome === BUDGET_TIMEOUT) {
        failure = { message: "retry timed out" };
        break;
      }
      const { error } = outcome;
      if (!error || (hold?.id && error.code === "23505")) return;
      failure = { code: error.code, message: error.message };
      if (attempt === 1) {
        deadline = Date.now() + LOG_RETRY_BUDGET_MS;
      } else if (hold?.id && /Missing AI reservation/i.test(error.message ?? "")) {
        const check = await bounded(
          admin.from("ai_log").select("id").eq("reservation_id", hold.id).limit(1),
        );
        if (check !== BUDGET_TIMEOUT && !check.error && (check.data?.length ?? 0) > 0) return;
      }
    } catch (e) {
      failure = { message: e instanceof Error ? e.message : "insert threw" };
      if (attempt === 1) deadline = Date.now() + LOG_RETRY_BUDGET_MS;
    }
  }
  // Structured, no secrets: identifiers and the database's own error text only.
  console.error("ai_log insert failed", {
    attempts: 2,
    intent: row.intent,
    model: row.model,
    reservation_id: hold?.id ?? null,
    code: failure?.code ?? null,
    message: failure?.message ?? null,
  });
}

/** Max time to wait for the budget RPC before treating it as unavailable. */
export const BUDGET_RPC_TIMEOUT_MS = 4000;

// During a rolling deployment the server may precede Drizzle 0006. Cache
// only schema availability, never decisions about an individual user.
let nextSchemaProbe = 0;
let reservationSchemaSeen = false;

/**
 * Daily token cap check. Fails CLOSED: if the budget RPC errors, throws, hangs
 * past BUDGET_RPC_TIMEOUT_MS, or returns anything other than a boolean, we
 * cannot prove the user is under the cap, so the paid provider must not be
 * called. Callers map "unavailable" to a retryable 503 (never a hard lock-out).
 */
export async function checkAIBudget(
  admin: SupabaseClient,
  userId: string,
  hold?: BudgetHold,
): Promise<"ok" | "exhausted" | "unavailable"> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("has_ai_budget timeout")), BUDGET_RPC_TIMEOUT_MS);
    });
    let id = hold && Date.now() >= nextSchemaProbe ? crypto.randomUUID() : undefined;
    const existingGate = () => admin.rpc("has_ai_budget", { _user_id: userId });
    let result = await Promise.race([
      hold && id
        ? admin.rpc("reserve_ai_budget", { _user_id: userId, _id: id, _units: hold.units })
        : existingGate(),
      timeout,
    ]);
    // Only PostgREST's exact missing-function response qualifies. An outage,
    // permission failure, busy hold or refusal must never retry via another gate.
    if (
      id &&
      !reservationSchemaSeen &&
      result.error?.code === "PGRST202" &&
      result.error.message.includes("public.reserve_ai_budget")
    ) {
      nextSchemaProbe = Date.now() + 60_000;
      id = undefined;
      result = await Promise.race([existingGate(), timeout]);
    } else if (id && !result.error) {
      reservationSchemaSeen = true;
      nextSchemaProbe = 0;
    }
    const { data, error } = result;
    if (error) {
      console.error("has_ai_budget rpc failed", error);
      return "unavailable";
    }
    if (data === true) {
      if (hold && id) {
        hold.id = id;
        hold.release = async () => {
          hold.release = undefined;
          try {
            const result = await admin.rpc("release_ai_budget", { _user_id: userId, _id: id });
            if (result.error) console.error("AI hold release failed", result.error);
          } catch (e) {
            console.error("AI hold release failed", e);
          }
        };
      }
      return "ok";
    }
    if (data === false) return "exhausted";
    console.error("has_ai_budget returned a non-boolean", typeof data);
    return "unavailable";
  } catch (e) {
    console.error("has_ai_budget rpc threw", e);
    return "unavailable";
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Usage accrual for routes whose provider does not report tokens. The daily cap
 * (has_ai_budget) uses settled ai_log units, so every paid call must write a row.
 * Where the provider reports usage we use it; otherwise these conservative
 * token-equivalent estimates apply. One place, so they can be tuned together.
 */
export const USAGE_ESTIMATE = {
  /** Text: ~4 characters per token. */
  CHARS_PER_TOKEN: 4,
  /**
   * Token-equivalents are valued at $20 per 1M (voice-pricing.ts TOKEN_EQUIVALENT_USD).
   * OpenAI gpt-4o-mini-tts: ~$0.015/min of speech (~900 chars) => ~$0.017/1K chars
   * => ~1 character per token-equivalent (rounded up in cost).
   * Source: https://developers.openai.com/api/docs/pricing (2026-11-15).
   */
  TTS_CHARS_PER_TOKEN: 1,
  /** ElevenLabs Flash: $0.04 per 1K chars (https://elevenlabs.io/pricing/api) => 0.5 chars per token-equivalent. */
  ELEVENLABS_CHARS_PER_TOKEN: 0.5,
  /** Speech-to-text: token-equivalents per KB of uploaded audio, with a floor. */
  STT_TOKENS_PER_KB: 2,
  STT_MIN_TOKENS: 50,
  /** One live voice session mint (OpenAI Realtime) or Simli session token. */
  SESSION_MINT_TOKENS: 3000,
} as const;

export const estimateTextTokens = (chars: number) =>
  Math.max(1, Math.ceil(Math.max(0, chars) / USAGE_ESTIMATE.CHARS_PER_TOKEN));
export const estimateTtsTokens = (chars: number) =>
  Math.max(1, Math.ceil(Math.max(0, chars) / USAGE_ESTIMATE.TTS_CHARS_PER_TOKEN));
export const estimateElevenLabsTokens = (chars: number) =>
  Math.max(1, Math.ceil(Math.max(0, chars) / USAGE_ESTIMATE.ELEVENLABS_CHARS_PER_TOKEN));
export const estimateSttTokens = (bytes: number) =>
  Math.max(
    USAGE_ESTIMATE.STT_MIN_TOKENS,
    Math.ceil(Math.max(0, bytes) / 1024) * USAGE_ESTIMATE.STT_TOKENS_PER_KB,
  );

/** Best-effort usage row for the daily cap. Never throws, never blocks a response. */
export async function recordAIUsage(
  userId: string,
  row: {
    intent: string;
    model: string;
    promptTokens: number;
    completionTokens?: number;
    startedAt?: number;
  },
  admin?: SupabaseClient | null,
  hold?: BudgetHold,
): Promise<void> {
  try {
    const client = admin ?? serviceClient();
    if (!client) return;
    await logAIRequest(
      client,
      {
        user_id: userId,
        intent: row.intent,
        model: row.model,
        prompt_tokens: Math.max(0, Math.round(row.promptTokens)),
        completion_tokens: Math.max(0, Math.round(row.completionTokens ?? 0)),
        latency_ms: row.startedAt ? Date.now() - row.startedAt : 0,
        status: "ok",
      },
      hold,
    );
  } catch (e) {
    console.error("recordAIUsage failed", e);
  }
}

async function freeAllowanceGate(
  admin: SupabaseClient,
  userId: string,
  units: number,
  reserved: Promise<string | undefined>,
): Promise<"ok" | "exhausted" | "unavailable"> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("free allowance timeout")), BUDGET_RPC_TIMEOUT_MS);
    });
    return await Promise.race([checkFreeAllowance(admin, userId, units, reserved), timeout]);
  } catch (e) {
    console.error("free allowance check failed", e);
    return "unavailable";
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Route gate. Returns a refusal Response (429 `daily_limit` over cap, 503
 * `ai_budget_unavailable` retryable when the cap cannot be verified) or null
 * when the request may proceed. Run it AFTER consent and rate limit. Pass
 * `admin` if the route already has one. Clients tell the refusals apart by
 * `code` (src/lib/ai/refusal.ts), never by the status alone. Pass the request's
 * `headers`: requests from the iPhone app get the free allowance (see
 * appUsesFreeAllowance). A failed look-up there is "unavailable", never "ok".
 */
export async function requireAIBudget(
  userId: string,
  admin?: SupabaseClient | null,
  hold?: BudgetHold,
  headers?: Headers | null,
): Promise<Response | null> {
  const client = admin ?? serviceClient();
  let budget: "ok" | "exhausted" | "unavailable" = client ? "ok" : "unavailable";
  if (client) {
    // Side by side: one after the other they were an extra round trip on each of the
    // three requests of a spoken turn. A refused request gives its hold back.
    const reservation = checkAIBudget(client, userId, hold);
    const free = appUsesFreeAllowance(headers)
      ? freeAllowanceGate(client, userId, hold?.units ?? 1, reservation.then(() => hold?.id))
      : Promise.resolve("ok" as const);
    const [full, app] = await Promise.all([reservation, free]);
    budget = app === "ok" ? full : app;
    if (budget !== "ok") await hold?.release?.();
  }
  if (budget === "ok") return null;
  const json = (status: number, body: Record<string, unknown>, extra?: Record<string, string>) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { "Content-Type": "application/json", ...extra },
    });
  if (budget === "exhausted") {
    // The window is rolling (has_ai_budget sums the last 24 hours), so the
    // message must not promise a reset at midnight. The body carries when the
    // oldest still-counted usage ages out (best effort; absent if the lookup
    // fails, and older clients ignore the extra fields).
    return json(429, dailyLimitBody(client ? await loadNextFree(client, userId) : null));
  }
  return json(
    503,
    {
      error: "AI is temporarily unavailable. Please try again in a moment.",
      code: AI_REFUSAL.BUDGET_UNAVAILABLE,
      retryable: true,
    },
    { "Retry-After": "10" },
  );
}
