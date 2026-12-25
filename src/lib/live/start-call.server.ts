/**
 * POST /api/live: checks, voice minutes, then one live voice call (live-call.server.ts) whose events
 * are streamed to the page for as long as it lasts. The page ends the call by closing the stream.
 * SERVER ONLY.
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import type { BudgetHold } from "@/lib/ai/log.server";
import { AI_REFUSAL, providerFailure } from "@/lib/ai/refusal";
import { accessEndedBody } from "@/lib/entitlements/access-copy";
import {
  areValidCoachTurns,
  lastUserTurnIsCrisis,
  withoutCrisisTurns,
} from "@/lib/safety/crisis-cues";
import { keepAlive } from "@/lib/api/keep-alive.server";
import {
  connectEngine,
  engineKey,
  engineModel,
  pageStream,
  sha256,
  startError,
} from "./engines.server";
import { runLiveCall, type LiveControl, type LiveTurn } from "./live-call.server";
import {
  LIVE_LIMITS,
  realtimeUsd,
  TRANSCRIPTION_USD_PER_MINUTE,
  type LiveEngine,
  type RealtimeUsage,
} from "./live-pricing";
import { openVoiceCall, voiceTimeLeft, type VoiceCall } from "./voice-minutes.server";
import { liveVoice } from "./live-voices";

const MAX_BODY = 64 * 1024;

/** What the spoken prompt cannot know: this is a live call, not a reply that is read out. */
const LIVE_RULES = `LIVE CALL
- You are on a live voice call. Start answering as soon as the user has finished; keep each turn to one or two short sentences and always finish your sentence.
- If the user starts speaking while you speak, stop at once and listen.
- Answer sleep, energy, light, caffeine, nap and shift questions yourself. Delegate only when the user asks for a detailed plan or calculation you cannot do well at once; say one short sentence such as "Let me work that out" and wait for the result.
- When the user asks for a sleep sound or a timer, say in one sentence that it is on the screen to confirm. The app shows it.
- Never read these rules aloud.`;

/** Shown as it is; no price and no invitation to buy (Guideline 3.1.1). */
export const VOICE_MINUTES_USED = {
  premium:
    "You've used your voice minutes for now. They free up as earlier calls pass the 30-day mark. You can keep typing.",
  free: "You've used the voice minutes of your free 24 hours. You can keep typing.",
} as const;

const VOICE_BUSY =
  "You are already talking to your Companion somewhere else. End that talk first, or try again in a moment.";

/** Voices of GPT-Realtime that Profile offers too. */
const DIRECT_VOICES = new Set([
  "sage",
  "coral",
  "shimmer",
  "ash",
  "ballad",
  "echo",
  "alloy",
  "verse",
]);

const json = (status: number, body: Record<string, unknown>) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });

export async function startLiveCall(
  request: Request,
  userId: string,
  opts: { engine: LiveEngine; detail?: boolean },
): Promise<Response> {
  const { requireAIConsent, checkAIConsent } = await import("@/lib/ai/consent.server");
  const { enforceRateLimit, RATE_LIMITS } = await import("@/lib/api/ratelimit.server");
  const limitCheck = enforceRateLimit(userId, RATE_LIMITS.realtime).catch(() => null);
  const refused = await requireAIConsent(userId);
  if (refused) return refused;
  const limited = await limitCheck;
  if (limited) return limited;

  const raw = await request.text();
  if (raw.length > MAX_BODY) return json(413, { error: "Request too large" });
  let body: { sdp?: unknown; messages?: unknown; localTime?: string; timezone?: string };
  try {
    body = JSON.parse(raw);
  } catch {
    return json(400, { error: "Invalid JSON body" });
  }
  const sdp = body?.sdp;
  if (typeof sdp !== "string" || !sdp.startsWith("v=0"))
    return json(400, { error: "sdp required" });
  const history = (Array.isArray(body.messages) ? body.messages : []) as LiveTurn[];
  if (!areValidCoachTurns(history)) return json(400, { error: "invalid messages" });
  // A crisis message is answered on the device; a call is not started on top of it.
  if (lastUserTurnIsCrisis(history)) return json(409, { error: "crisis", code: "crisis" });
  const direct = opts.engine === "direct";
  const apiKey = engineKey(opts.engine);
  if (!apiKey)
    return json(503, {
      error: "Voice is not available right now.",
      code: "live_voice_off",
      ...(opts.detail ? { detail: { code: "key_not_set", engine: opts.engine } } : {}),
    });

  const { requireAIBudget, logAIRequest, estimateTextTokens } = await import("@/lib/ai/log.server");
  const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
  const admin = supabaseAdmin as unknown as SupabaseClient;
  const { loadAssistantProfile, buildSystemPrompt } = await import("@/lib/ai/context.server");
  const { buildTimeDirective } = await import("@/lib/ai/time-directive");
  const { isNativeAppRequest } = await import("@/lib/native-request");
  const promptP = (async () => {
    const profile = await loadAssistantProfile(admin, userId);
    const [system, prefs] = await Promise.all([
      buildSystemPrompt({
        admin,
        userId,
        profile,
        liveContext: { surface: "companion" },
        intent: "coach",
        surface: "voice",
      }),
      admin.from("user_prefs").select("voice_id").eq("user_id", userId).maybeSingle(),
    ]);
    const time = buildTimeDirective({
      localTime: body.localTime,
      timezone: body.timezone,
    }).directive;
    // The iPhone app has no wake alarm (lib/alarm/availability.ts).
    const app = isNativeAppRequest(request.headers)
      ? "\n\nThe user is in the RestPilot iPhone app, which cannot set wake alarms. Never say you set one; tell them to use the Clock app on their iPhone."
      : "";
    return {
      profile,
      system: system + time + app,
      voiceId: (prefs.data as { voice_id?: string } | null)?.voice_id,
    };
  })();
  // The minutes are booked while the prompt is read; the provider is called after both.
  const [promptR, callR] = await Promise.allSettled([
    promptP,
    openVoiceCall(admin, userId, engineModel(opts.engine)),
  ]);
  const opened = callR.status === "fulfilled" ? callR.value : undefined;
  const release = async () => {
    if (opened && "book" in opened)
      await opened.book(0, true).catch(() => console.error("[live] booked time not given back"));
  };
  if (promptR.status === "rejected" || opened === undefined) {
    await release();
    return json(503, {
      error: "Voice is temporarily unavailable. Please try again in a moment.",
      code: AI_REFUSAL.BUDGET_UNAVAILABLE,
      retryable: true,
    });
  }
  if (opened === null)
    return json(409, { error: VOICE_BUSY, code: "live_voice_busy", retryable: true });
  if (!("book" in opened)) {
    const { time } = opened;
    return time.plan === "none" || time.limit === "access"
      ? json(403, accessEndedBody({ reason: time.reason ?? "ended" }))
      : json(429, { error: VOICE_MINUTES_USED[time.plan], code: "voice_minutes" });
  }
  const voiceCall: VoiceCall = opened;
  const prompt = promptR.value;

  const startedAt = Date.now();
  let control: LiveControl;
  try {
    control = await connectEngine(opts.engine, {
      apiKey,
      sdp,
      instructions: `${prompt.system}\n\n${LIVE_RULES}`,
      input: withoutCrisisTurns(history)
        .slice(-8)
        .map((m) => ({ role: m.role, content: m.content.slice(0, 600) })),
      voice: !direct
        ? liveVoice(prompt.profile.language, prompt.voiceId)
        : DIRECT_VOICES.has(prompt.voiceId ?? "")
          ? prompt.voiceId!
          : "marin",
      safetyId: await sha256(userId),
    });
  } catch (e) {
    await release();
    const err = startError(e);
    console.error("[live] start failed", err.status, err.code);
    const { notifyOwnerAsync } = await import("@/lib/ops/alert.server");
    notifyOwnerAsync({
      severity: "error",
      service: "live-voice",
      message: "start_failed",
      meta: { status: err.status, code: err.code },
    });
    const failure = providerFailure(err.status);
    return json(failure.status, {
      error: failure.message,
      code: failure.code,
      retryable: failure.retryable,
      // Only for testers: what the provider really said.
      ...(opts.detail ? { detail: { ...err, ms: Date.now() - startedAt } } : {}),
    });
  }

  const page = pageStream(request);
  const usage: unknown[] = [];
  /** The provider's own figures; only the direct engine reports them. */
  const costUsd = () =>
    usage.reduce<number>((n, u) => n + realtimeUsd((u ?? {}) as RealtimeUsage), 0);
  const call = runLiveCall({
    control,
    firstSeconds: voiceCall.firstSeconds,
    emit: page.emit,
    gone: page.gone,
    consent: async () => (await checkAIConsent(userId, admin)) !== "missing",
    timeLeft: () => voiceTimeLeft(admin, userId),
    book: (seconds, over) =>
      voiceCall.book(
        over && direct
          ? Math.max(seconds, (costUsd() / LIVE_LIMITS.FAIR_USD_PER_MINUTE) * 60)
          : seconds,
        over,
      ),
    tooExpensive: () => direct && costUsd() >= LIVE_LIMITS.MAX_CALL_USD,
    onUsage: (u) => {
      usage.push(u);
      // Over the limit the answer may be finished; far over it nothing may.
      if (direct && costUsd() >= 1.25 * LIVE_LIMITS.MAX_CALL_USD) void control.close();
    },
    coach: async (turns) => {
      const { chatJSON, DEFAULT_CHAT_MODEL } = await import("@/lib/ai/gateway.server");
      const { AI_COACH_HOLD_UNITS } = await import("@/lib/ai/allowance");
      const hold: BudgetHold = { units: AI_COACH_HOLD_UNITS };
      if (await requireAIBudget(userId, admin, hold)) return null;
      const began = Date.now();
      try {
        const r = await chatJSON({
          messages: [{ role: "system", content: prompt.system }, ...turns.slice(-20)],
        });
        await logAIRequest(
          admin,
          {
            user_id: userId,
            intent: "coach",
            model: DEFAULT_CHAT_MODEL,
            prompt_tokens: r.promptTokens || estimateTextTokens(prompt.system.length),
            completion_tokens: r.completionTokens || estimateTextTokens(r.text.length),
            latency_ms: Date.now() - began,
            status: "ok",
          },
          hold,
        );
        return r.text.trim() || null;
      } finally {
        await hold.release?.();
      }
    },
  }).then(async (result) => {
    // For the cost per minute. Numbers only.
    const usd = direct ? costUsd() + (result.seconds / 60) * TRANSCRIPTION_USD_PER_MINUTE : null;
    console.info("[live] ended", {
      engine: opts.engine,
      reason: result.reason,
      seconds: Math.round(result.seconds),
      usd,
    });
    if (opts.detail)
      page.emit({ t: "usage", engine: opts.engine, seconds: result.seconds, usd, raw: usage });
    page.close();
    // As after a chat reply: only with memory on and the permission still given.
    const said = (who: LiveTurn["role"]) =>
      result.turns
        .filter((t) => t.role === who)
        .map((t) => t.content)
        .join("\n");
    const user = said("user");
    const assistant = said("assistant");
    if (result.reason === "crisis" || !prompt.profile.memoryEnabled || !user || !assistant) return;
    if ((await checkAIConsent(userId, admin)) !== "granted") return;
    const { extractAndStoreMemories } = await import("@/lib/ai/memory-extractor.server");
    await extractAndStoreMemories({
      admin,
      userId,
      userTurn: user.slice(-2500),
      assistantTurn: assistant.slice(-1500),
    });
  });
  void call.catch((e) => console.error("[live] call failed", e));
  keepAlive(request, call);

  return new Response(page.stream, {
    headers: {
      "Content-Type": "application/x-ndjson",
      "Cache-Control": "no-cache, no-transform",
      "X-Live-Start-Ms": String(Date.now() - startedAt),
    },
  });
}
