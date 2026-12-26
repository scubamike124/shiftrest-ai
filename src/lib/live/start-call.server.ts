/**
 * POST /api/live: checks, voice minutes, then one live voice call (live-call.server.ts) whose events
 * are streamed to the page for as long as it lasts. The page ends the call by closing the stream.
 * SERVER ONLY.
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import type { BudgetHold } from "@/lib/ai/log.server";
import { AI_REFUSAL, providerFailure } from "@/lib/ai/refusal";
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
  GPT_LIVE_USD_PER_MINUTE,
  LIVE_LIMITS,
  realtimeUsd,
  TRANSCRIPTION_USD_PER_MINUTE,
  UNSEEN_ANSWER_USD,
  type LiveEngine,
  type RealtimeUsage,
} from "./live-pricing";
import { endLostCalls, isCallId, openVoiceCall, voiceTimeLeft } from "./voice-minutes.server";
import { VOICE_LINES } from "./live-lines";
import { liveVoice } from "./live-voices";
import { accessEndedBody } from "@/lib/entitlements/access-copy";
import { LIVE_ENGINE } from "./live-access.server";
import { BUDGET_USD, spentUsd } from "./voice-money.server";

const MAX_BODY = 64 * 1024;

/** What the spoken prompt cannot know: this is a live call, not a reply that is read out. */
const LIVE_RULES = `LIVE CALL
- You are on a live voice call. Start answering as soon as the user has finished; keep each turn to one or two short sentences and always finish your sentence.
- If the user starts speaking while you speak, stop at once and listen.
- Answer sleep, energy, light, caffeine, nap and shift questions yourself. Delegate only when the user asks for a detailed plan or calculation you cannot do well at once; say one short sentence such as "Let me work that out" and wait for the result.
- When the user asks for a sleep sound or a timer, say in one sentence that it is on the screen to confirm. The app shows it.
- Never read these rules aloud.`;

/** Why nobody can talk now, in plain words. The other lines are the page's own (live-lines.ts). */
const SAY = {
  minutes: VOICE_LINES.minutes!,
  budget: VOICE_LINES.budget!,
  off: VOICE_LINES.off!,
  replaced: "This talk was ended because a newer one has started. Tap to talk again.",
} as const;
const NOT_NOW = {
  error: "Voice is temporarily unavailable. Please try again in a moment.",
  code: AI_REFUSAL.BUDGET_UNAVAILABLE,
  retryable: true,
};
export const VOICE_NAMES: Record<LiveEngine, string> = {
  direct: "The live voice",
  gateway: "The second live voice",
};
const KEY_NAMES: Record<LiveEngine, string> = {
  direct: "OPENAI_API_KEY",
  gateway: "LOVABLE_API_KEY",
};

/** The most the time up to `seconds` can cost, counted from what has been reported so far. */
function bookedUsd(engine: LiveEngine, seconds: number, reported: number): number {
  return engine === "gateway"
    ? ((seconds + LIVE_LIMITS.CLOSING_SECONDS) * GPT_LIVE_USD_PER_MINUTE) / 60
    : reported + LIVE_LIMITS.DIRECT_BLOCK_USD;
}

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

/**
 * Can this account start a talk? When not (minutes or test money used up, or no key), it gets the Companion
 * with the usual voice. Without any access the live page says how to get it. Throws when it cannot be known.
 */
export async function voiceReady(admin: SupabaseClient, userId: string): Promise<boolean> {
  if (!engineKey(LIVE_ENGINE)) return false;
  await endLostCalls(admin, userId); // what they had booked is free again
  const time = await voiceTimeLeft(admin, userId);
  if (time.plan === "none") return true;
  if (time.seconds < LIVE_LIMITS.SHORTEST_CALL_SECONDS) return false;
  if (time.plan !== "test") return true;
  await endLostCalls(admin);
  const first = bookedUsd(LIVE_ENGINE, LIVE_LIMITS.BLOCK_SECONDS, 0);
  return (await spentUsd(admin)) + first <= BUDGET_USD;
}

export async function startLiveCall(
  request: Request,
  userId: string,
  /** `test`: a tester or admin is told what the voice service has really said. */
  opts: { engine: LiveEngine; test: boolean },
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
  let body: {
    sdp?: unknown;
    call?: unknown;
    messages?: unknown;
    localTime?: string;
    timezone?: string;
  };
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
      error: opts.test
        ? `${VOICE_NAMES[opts.engine]} cannot start: the key ${KEY_NAMES[opts.engine]} is not set on the server. Tap the mic and we go on with the usual voice.`
        : SAY.off,
      code: "live_voice_off",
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
    openVoiceCall(
      admin,
      userId,
      opts.engine,
      engineModel(opts.engine),
      bookedUsd(opts.engine, LIVE_LIMITS.BLOCK_SECONDS, 0),
      isCallId(body.call) ? body.call : undefined,
    ),
  ]);
  const opened = callR.status === "fulfilled" ? callR.value : undefined;
  /** `usd` is 0 only when the voice service has refused with an answer: then nothing ran. */
  const release = async (usd: number, facts: Record<string, unknown>) => {
    if (opened && typeof opened === "object" && "book" in opened)
      await opened
        .book(0, usd, true, facts)
        .catch(() => console.error("[live] the call stays booked at the most"));
  };
  if (promptR.status === "rejected" || opened === undefined) {
    await release(0, { refused: "not_ready" });
    return json(503, NOT_NOW);
  }
  if (typeof opened === "string")
    return json(opened === "replaced" ? 409 : 429, {
      error: SAY[opened],
      code: `live_voice_${opened}`,
    });
  if ("none" in opened) {
    const { plan, limit, reason } = opened.none;
    return plan === "none" || limit === "access"
      ? json(403, accessEndedBody({ reason: reason ?? "ended" }))
      : json(429, { error: SAY.minutes, code: "live_voice_minutes" });
  }
  const voiceCall = opened;
  const maxUsd = LIVE_LIMITS.MAX_CALL_USD[voiceCall.test ? "test" : "customer"];
  const prompt = promptR.value;

  const startedAt = Date.now();
  let control: LiveControl;
  const giveUp = new AbortController();
  let late: ReturnType<typeof setTimeout> | undefined;
  const connecting = connectEngine(opts.engine, {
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
    signal: giveUp.signal,
  });
  try {
    control = await Promise.race([
      connecting,
      new Promise<never>((_, reject) => {
        late = setTimeout(() => {
          giveUp.abort();
          reject(Object.assign(new Error(), { code: "connect_timeout" }));
        }, LIVE_LIMITS.CONNECT_SECONDS * 1000);
      }),
    ]);
  } catch (e) {
    // Accepted after all: end it.
    keepAlive(
      request,
      connecting.then((c) => c.close()).catch(() => undefined),
    );
    const err = startError(e);
    const nothingRan = err.status !== null && err.status >= 400 && !/^control_/.test(err.code);
    await release(nothingRan ? 0 : bookedUsd(opts.engine, LIVE_LIMITS.BLOCK_SECONDS, 0), {
      refused: err.code,
      status: err.status,
    });
    console.error("[live] start failed", err.status, err.code);
    if (!opts.test) {
      const { notifyOwnerAsync } = await import("@/lib/ops/alert.server");
      notifyOwnerAsync({
        severity: "error",
        service: "live-voice",
        message: "start_failed",
        meta: { status: err.status, code: err.code },
      });
    }
    return json(502, {
      error: opts.test
        ? `${VOICE_NAMES[opts.engine]} could not start: the voice service refused (${[err.status, err.code].filter(Boolean).join(" ")}).`
        : SAY.off,
      code: "live_voice_refused",
    });
  } finally {
    clearTimeout(late);
  }

  const startMs = Date.now() - startedAt;
  // From here on the row knows the call at the provider, so that it can be ended without this server.
  const known = await voiceCall.began(control.created.session.id).catch(() => null);
  if (!known) {
    keepAlive(
      request,
      control.close().catch(() => undefined),
    );
    await release(direct ? 0 : bookedUsd("gateway", 0, 0), { refused: "replaced" });
    return known === null
      ? json(503, NOT_NOW)
      : json(409, { error: SAY.replaced, code: "live_voice_replaced" });
  }
  const page = pageStream(request);
  const usage: (RealtimeUsage & { status?: string })[] = [];
  const states: string[] = [];
  /** An answer whose use of tokens has not been reported, or a report that came without it. */
  let unreported = false;
  let answering = false;
  let heardUser = false;
  /** The user has spoken since the last report: an answer may be on its way that nobody has seen yet. */
  let asked = false;
  const reported = () => usage.reduce((n, u) => n + realtimeUsd(u), 0);
  let booked = bookedUsd(opts.engine, voiceCall.firstSeconds, 0);
  /** The real cost at the end; the booked amount where it is not known. */
  const finalUsd = (seconds: number) => {
    const accepted = (Date.now() - startedAt) / 1000;
    // Billed by the second from the accepted start until it is closed.
    if (!direct) return bookedUsd("gateway", accepted, 0);
    const spoken = (seconds * TRANSCRIPTION_USD_PER_MINUTE) / 60;
    if (answering || unreported) return booked;
    if (!states.length) return heardUser ? booked : 0.03; // nobody said anything
    return (asked ? Math.min(booked, reported() + UNSEEN_ANSWER_USD) : reported()) + spoken;
  };
  /** A customer's call that has cost more than planned uses up more minutes. */
  const charged = (seconds: number) =>
    voiceCall.test || !direct
      ? seconds
      : Math.max(seconds, (reported() / LIVE_LIMITS.FAIR_USD_PER_MINUTE) * 60);
  const call = runLiveCall({
    control,
    firstSeconds: voiceCall.firstSeconds,
    emit: (e) => {
      if (e.t === "text") {
        if (e.who === "assistant") answering = true;
        else heardUser = asked = true;
      }
      return page.emit(e);
    },
    gone: page.gone,
    consent: async () => (await checkAIConsent(userId, admin)) !== "missing",
    timeLeft: () => voiceTimeLeft(admin, userId),
    book: async (seconds, over, reason) => {
      if (over)
        return voiceCall.book(charged(seconds), finalUsd(seconds), true, {
          reason,
          startMs,
          answers: states.length,
          cut: direct ? states.filter((x) => x !== "completed").length : null,
          audioOut: usage.reduce((n, u) => n + (u.output_token_details?.audio_tokens ?? 0), 0),
        });
      const usd = bookedUsd(opts.engine, seconds, reported());
      const answer = await voiceCall.book(seconds, usd, false);
      if (answer === "saved") booked = usd;
      return answer;
    },
    alive: () => voiceCall.alive(reported()),
    // The answer may still be finished; past what is booked nothing may.
    tooExpensive: () =>
      (direct ? reported() : bookedUsd(opts.engine, (Date.now() - startedAt) / 1000, 0)) >=
      maxUsd - LIVE_LIMITS.DIRECT_BLOCK_USD / 2,
    onUsage: (u) => {
      const x = (u ?? {}) as RealtimeUsage & { status?: string };
      usage.push(x);
      if (!direct) return;
      if (x.status) {
        states.push(x.status);
        answering = asked = false;
        if (!x.input_token_details || !x.output_token_details) unreported = true;
        void voiceCall.alive(reported()).catch(() => undefined);
      }
      if (reported() >= Math.min(booked, maxUsd)) void control.close();
    },
    coach: async (turns) => {
      const { chatJSON, DEFAULT_CHAT_MODEL } = await import("@/lib/ai/gateway.server");
      const { AI_COACH_HOLD_UNITS } = await import("@/lib/ai/allowance");
      const hold: BudgetHold = { units: AI_COACH_HOLD_UNITS };
      if (await requireAIBudget(userId, admin, hold)) return null;
      const began = Date.now();
      try {
        const r = await chatJSON({
          userId,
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
      "X-Live-Call": voiceCall.id,
    },
  });
}
