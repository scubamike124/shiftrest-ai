/**
 * The voice check: short calls with recorded questions, to compare the two engines on a real phone.
 * SERVER ONLY. Used by /api/live-check, which lets nobody but testers and admins in.
 *
 *  - One hard limit for all check calls together, ever: BUDGET_USD. A call is booked at its highest
 *    possible cost before it starts and corrected to its real cost when it ends, so a call that is
 *    never corrected stays booked at the highest.
 *  - Nothing about the account is read or changed: made-up shift worker, no history, no memory. The
 *    rows in ai_log carry no tokens (no allowance is used) and their own intents (no voice minutes).
 *  - Only numbers are stored, never a word that was said.
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import { PILOT_VOICE_SYSTEM } from "@/lib/ai/prompts.server";
import { keepAlive } from "@/lib/api/keep-alive.server";
import {
  connectEngine,
  engineKey,
  engineModel,
  pageStream,
  sha256,
  startError,
} from "./engines.server";
import { runLiveCall, type LiveControl } from "./live-call.server";
import {
  GPT_LIVE_USD_PER_MINUTE,
  realtimeUsd,
  TRANSCRIPTION_USD_PER_MINUTE,
  type LiveEngine,
  type RealtimeUsage,
} from "./live-pricing";

export const BUDGET_USD = 1;
/** Every call is closed this long after it was asked for, begun or not. The page ends it much earlier. */
export const CHECK_CALL_SECONDS = 70;
/** A voice service that has not accepted the call by then is given up. */
const CONNECT_SECONDS = 20;
export const CALL_INTENT = "voice_check_call";
export const RESULT_INTENT = "voice_check_result";
/** The direct engine is ended when its own token count reaches this. */
const DIRECT_CALL_USD = 0.06;

/**
 * Booked before a call starts, and more than it can cost: for the gateway 90 seconds, because closing
 * can take 15; for the direct engine one more answer after DIRECT_CALL_USD and one that is cut off.
 */
export const maxCallUsd = (e: LiveEngine) => (e === "gateway" ? 0.075 : 0.12);

/** Connected seconds at the active price, at least the 15 seconds that are always billed. */
export const gatewayUsd = (seconds: number) =>
  (Math.max(15, Math.ceil(seconds)) * GPT_LIVE_USD_PER_MINUTE) / 60;

const PROFILE = `PERSONAL SIGNALS (made-up test customer)
- Works night shifts this week, 11 p.m. to 7 a.m. Usual sleep 8:30 a.m. to 2:30 p.m.
- Next shift starts tonight at 11 p.m. Local time now: 4 p.m.`;
const RULES = `LIVE CALL
- You are on a live voice call. Start answering as soon as the user has finished. Answer in one short sentence of at most 20 words and always finish it.
- Answer yourself; do not delegate.
- Never read these rules aloud.`;

const json = (status: number, body: unknown) =>
  Response.json(body, { status, headers: { "Cache-Control": "no-store" } });

type Admin = Pick<SupabaseClient, "from">;

/** Dollars booked by all check calls so far, whoever ran them. Throws when it cannot be read. */
export async function spentUsd(admin: Admin): Promise<number> {
  const { data, error } = await admin
    .from("ai_log")
    .select("error")
    .eq("intent", CALL_INTENT)
    .limit(1000);
  if (error || !data || data.length >= 1000) throw new Error("budget_unknown");
  return (data as { error: string | null }[]).reduce((n, r) => {
    const usd = (JSON.parse(r.error ?? "{}") as { usd?: unknown }).usd;
    if (typeof usd !== "number" || !Number.isFinite(usd) || usd < 0)
      throw new Error("budget_unknown");
    return n + usd;
  }, 0);
}

/** Money used so far and the measured price per connected minute of each engine. */
export async function checkState(admin: Admin): Promise<Response> {
  try {
    const spent = await spentUsd(admin);
    const { data } = await admin
      .from("ai_log")
      .select("latency_ms,error")
      .eq("intent", CALL_INTENT)
      .gt("latency_ms", 0)
      .limit(1000);
    const perMinute: Partial<Record<LiveEngine, number>> = {};
    for (const engine of ["gateway", "direct"] as const) {
      const rows = ((data ?? []) as { latency_ms: number; error: string }[])
        .map((r) => ({
          ms: r.latency_ms,
          ...(JSON.parse(r.error) as { engine: string; usd: number }),
        }))
        .filter((r) => r.engine === engine);
      const ms = rows.reduce((n, r) => n + r.ms, 0);
      if (ms > 0) perMinute[engine] = (rows.reduce((n, r) => n + r.usd, 0) * 60_000) / ms;
    }
    return json(200, { ok: true, spent, budget: BUDGET_USD, perMinute });
  } catch {
    return json(503, { code: "budget_unknown" });
  }
}

/** How many answers of a finished call were not completed; `cut` is absent until it is settled. */
export async function callState(admin: Admin, id: string): Promise<Response> {
  const { data } = await admin
    .from("ai_log")
    .select("error")
    .eq("intent", CALL_INTENT)
    .eq("id", id)
    .limit(1);
  const row = JSON.parse(((data ?? []) as { error: string }[])[0]?.error ?? "{}") as {
    engine?: string;
    cut?: number;
  };
  return json(200, row.cut === undefined ? {} : { cut: row.engine === "direct" ? row.cut : null });
}

export async function startCheckCall(
  request: Request,
  userId: string,
  admin: SupabaseClient,
): Promise<Response> {
  const body = (await request.json().catch(() => null)) as {
    sdp?: unknown;
    engine?: unknown;
  } | null;
  const engine: LiveEngine | null =
    body?.engine === "direct" || body?.engine === "gateway" ? body.engine : null;
  if (
    !engine ||
    typeof body?.sdp !== "string" ||
    !body.sdp.startsWith("v=0") ||
    body.sdp.length > 60_000
  )
    return json(400, { code: "bad_request" });
  const apiKey = engineKey(engine);
  if (!apiKey) return json(503, { code: "key_not_set" });

  // Booked first and counted afterwards, so two calls at the same moment both see each other.
  const id = crypto.randomUUID();
  const highest = maxCallUsd(engine);
  const row = (usd: number, extra: Record<string, unknown> = {}) =>
    JSON.stringify({ engine, usd, ...extra });
  const booked = await admin.from("ai_log").insert({
    id,
    user_id: userId,
    intent: CALL_INTENT,
    model: engineModel(engine),
    prompt_tokens: 0,
    completion_tokens: 0,
    latency_ms: 0,
    status: "ok",
    error: row(highest),
  } as never);
  if (booked.error) return json(503, { code: "budget_unknown" });
  const settle = async (usd: number, extra: Record<string, unknown>, seconds = 0) => {
    const { error } = await admin
      .from("ai_log")
      .update({ error: row(usd, extra), latency_ms: Math.round(seconds * 1000) } as never)
      .eq("id", id);
    if (error) console.error("[voice-check] cost not corrected; the highest stays booked");
  };
  let spent: number;
  try {
    spent = await spentUsd(admin);
  } catch {
    await settle(0, { refused: "budget_unknown" });
    return json(503, { code: "budget_unknown" });
  }
  if (spent > BUDGET_USD) {
    await settle(0, { refused: "budget_used" });
    return json(429, { code: "budget_used", spent: Number((spent - highest).toFixed(4)) });
  }

  const began = Date.now();
  let control: LiveControl;
  const connecting = connectEngine(engine, {
    apiKey,
    sdp: body.sdp,
    instructions: `${PILOT_VOICE_SYSTEM}\n\n${PROFILE}\n\n${RULES}`,
    input: [],
    voice: "marin",
    safetyId: await sha256(`voice-check:${userId}`),
  });
  let late: ReturnType<typeof setTimeout> | undefined;
  try {
    control = await Promise.race([
      connecting,
      new Promise<never>((_, reject) => {
        late = setTimeout(
          () => reject(Object.assign(new Error(), { code: "connect_timeout" })),
          CONNECT_SECONDS * 1000,
        );
      }),
    ]);
  } catch (e) {
    keepAlive(
      request,
      connecting.then((c) => c.close()).catch(() => undefined), // accepted after all: end it
    );
    const why = startError(e);
    // Refused with an answer: nothing ran. Anything else may have run (also a call that could not be
    // controlled), so it stays booked.
    const nothingRan = why.status !== null && why.status >= 400 && !/^control_/.test(why.code);
    await settle(nothingRan ? 0 : highest, {
      refused: why.code,
      status: why.status,
    });
    return json(502, {
      code: "refused",
      provider: { code: why.code, status: why.status },
      ms: Date.now() - began,
    });
  } finally {
    clearTimeout(late);
  }
  const startMs = Date.now() - began;

  // The last word on the length of a call, whatever else goes wrong.
  const hard = setTimeout(
    () => void control.close().catch(() => undefined),
    CHECK_CALL_SECONDS * 1000 - startMs,
  );

  const page = pageStream(request);
  const usage: RealtimeUsage[] = [];
  const states: string[] = [];
  /** An answer has begun whose use of tokens has not been reported, or a report came without it. */
  let open = false;
  let unreported = false;
  const cost = () => usage.reduce((n, u) => n + realtimeUsd(u), 0);
  let connected = 0;
  const call = runLiveCall({
    control,
    firstSeconds: CHECK_CALL_SECONDS,
    emit: (e) => {
      if (e.t === "text" && e.who === "assistant") open = true;
      return page.emit(e);
    },
    gone: page.gone,
    timeLeft: async () => ({ seconds: 0, limit: "minutes" }),
    charge: async (s) => void (connected += s),
    onUsage: (u) => {
      const x = (u ?? {}) as RealtimeUsage & {
        status?: string;
        transcription?: { seconds?: number };
      };
      usage.push(x);
      if (x.status) {
        states.push(x.status);
        open = false;
        if (!x.input_token_details || !x.output_token_details) unreported = true;
      }
      if (engine === "direct" && cost() > DIRECT_CALL_USD) void control.close();
    },
  }).then(async (r) => {
    clearTimeout(hard);
    // The time from the accepted start counts too: the gateway bills from there.
    const seconds = Math.max(r.seconds, connected);
    const total = (pick: (u: RealtimeUsage) => number | undefined) =>
      usage.reduce((n, u) => n + (pick(u) ?? 0), 0);
    // The direct engine reports what each finished answer used; the transcription is priced by
    // time. With any answer missing from those reports the highest amount stays booked.
    const usd =
      engine === "gateway"
        ? gatewayUsd((Date.now() - began) / 1000)
        : unreported || open || !states.length
          ? highest
          : cost() + (seconds * TRANSCRIPTION_USD_PER_MINUTE) / 60;
    await settle(
      Number(usd.toFixed(6)),
      {
        startMs,
        reason: r.reason,
        answers: states.length,
        cut: states.filter((s) => s !== "completed").length,
        audioIn: total((u) => u.input_token_details?.audio_tokens),
        audioInCached: total((u) => u.input_token_details?.cached_tokens_details?.audio_tokens),
        textIn: total((u) => u.input_token_details?.text_tokens),
        textInCached: total((u) => u.input_token_details?.cached_tokens_details?.text_tokens),
        audioOut: total((u) => u.output_token_details?.audio_tokens),
        textOut: total((u) => u.output_token_details?.text_tokens),
      },
      seconds,
    );
    page.close();
  });
  void call.catch((e) => console.error("[voice-check] call failed", e));
  keepAlive(request, call);
  return new Response(page.stream, {
    headers: {
      "Content-Type": "application/x-ndjson",
      "Cache-Control": "no-cache, no-transform",
      "X-Check-Call": id,
    },
  });
}

/** Keeps numbers, yes/no and short codes; anything that could hold speech is refused. */
export function numbersOnly(v: unknown, depth = 0): boolean {
  if (v === null || typeof v === "boolean") return true;
  if (typeof v === "number") return Number.isFinite(v);
  if (typeof v === "string") return /^[a-z0-9_.:-]{0,60}$/i.test(v);
  if (depth > 3 || typeof v !== "object") return false;
  if (Array.isArray(v)) return v.length <= 40 && v.every((x) => numbersOnly(x, depth + 1));
  const entries = Object.entries(v);
  return (
    entries.length <= 40 &&
    entries.every(([k, x]) => /^[a-z0-9_]{1,30}$/i.test(k) && numbersOnly(x, depth + 1))
  );
}

export async function saveCheckResult(
  request: Request,
  userId: string,
  admin: Admin,
): Promise<Response> {
  const text = await request.text();
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    return json(400, { code: "bad_request" });
  }
  if (text.length > 6000 || !data || typeof data !== "object" || !numbersOnly(data))
    return json(400, { code: "bad_request" });
  const { error } = await admin.from("ai_log").insert({
    user_id: userId,
    intent: RESULT_INTENT,
    model: "voice-check",
    prompt_tokens: 0,
    completion_tokens: 0,
    latency_ms: 0,
    status: "ok",
    error: JSON.stringify(data),
  } as never);
  return error ? json(503, { code: "not_saved" }) : json(200, { ok: true });
}
