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
  UNHEARD_USD,
  UNSEEN_ANSWER_USD,
  type LiveEngine,
  type RealtimeUsage,
} from "./live-pricing";
import {
  affordable,
  endLostCalls,
  isCallId,
  openVoiceCall,
  readBooks,
  voiceTimeLeft,
  type VoiceCall,
} from "./voice-minutes.server";
import { VOICE_LINES } from "./live-lines";
import { liveVoice } from "./live-voices";
import { accessEndedBody } from "@/lib/entitlements/access-copy";
import { LIVE_ENGINE } from "./live-access.server";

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
  await endLostCalls(admin, { userId }); // what they had booked is free again
  const time = await voiceTimeLeft(admin, userId);
  if (time.plan === "none") return true;
  if (time.seconds < LIVE_LIMITS.SHORTEST_CALL_SECONDS) return false;
  const test = time.plan === "test";
  if (test) await endLostCalls(admin, "tests");
  return affordable(admin, test, bookedUsd(LIVE_ENGINE, LIVE_LIMITS.BLOCK_SECONDS, 0));
}

const isCall = (x: unknown): x is VoiceCall => typeof x === "object" && x !== null && "book" in x;

/** The account's own part of the instructions, and its voice. */
async function loadContext(
  admin: SupabaseClient,
  userId: string,
  later: (write: () => Promise<void>) => void,
) {
  const { loadAssistantProfile, buildSystemPrompt } = await import("@/lib/ai/context.server");
  const voiceP = admin.from("user_prefs").select("voice_id").eq("user_id", userId).maybeSingle();
  const [profile, prefs] = await Promise.all([loadAssistantProfile(admin, userId), voiceP]);
  const system = await buildSystemPrompt({
    admin,
    userId,
    profile,
    liveContext: { surface: "companion" },
    intent: "coach",
    surface: "voice",
    later,
  });
  return { profile, system, voiceId: (prefs.data as { voice_id?: string } | null)?.voice_id };
}

/** Loads what a start needs (a test compares the two), so that a server that has just been started does it before the tap. */
export async function warmUp(): Promise<void> {
  await Promise.all([
    import("@/lib/ai/consent.server"),
    import("@/lib/api/ratelimit.server"),
    import("@/lib/ai/log.server"),
    import("@/lib/ai/context.server"),
    import("@/lib/ai/prompts.server"),
    import("@/lib/ai/personal-signals.server"),
    import("@/lib/ai/time-directive"),
    import("@/lib/native-request"),
  ]);
}

/**
 * What only reads runs at the same time, also before the account is verified. Nothing is written before the
 * account is verified and its AI permission is known. The voice service is asked only when the call is booked
 * and the limit per minute allows it, and the page gets its answer only when the row knows the call, so that
 * it can always be ended from outside.
 */
export async function startLiveCall(
  request: Request,
  userId: string,
  opts: {
    engine: LiveEngine;
    /**
     * Is this really the account, and may it talk (live-access.server.ts)? `test`: a tester or admin is told
     * what the voice service has really said.
     */
    entered: Promise<{ allowed: boolean; test: boolean } | Response>;
    /** May be read ahead for this token (claimedUser)? */
    ahead: boolean;
  },
): Promise<Response> {
  if (Number(request.headers.get("content-length")) > MAX_BODY)
    return json(413, { error: "Request too large" });
  const t0 = Date.now();
  /** How long after the request each step was done; numbers only, for the page's report. */
  const ms: Record<string, number> = {};
  const done = (step: string) => void (ms[step] = Date.now() - t0);
  const { requireAIConsent, checkAIConsent } = await import("@/lib/ai/consent.server");
  const { enforceRateLimit, RATE_LIMITS } = await import("@/lib/api/ratelimit.server");
  const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
  const admin = supabaseAdmin as unknown as SupabaseClient;
  const direct = opts.engine === "direct";
  const apiKey = engineKey(opts.engine);
  const entering = opts.entered.then(
    (e) =>
      e instanceof Response || e.allowed
        ? e
        : json(404, { error: "Voice is not available right now.", code: "live_voice_off" }),
    () => json(503, NOT_NOW),
  );
  if (!opts.ahead) {
    const e = await entering;
    if (e instanceof Response) return e;
  }
  // Read ahead; looked at only further down.
  const consentP = requireAIConsent(userId);
  const booksP = readBooks(admin, userId);
  /** To be written when the talk has really begun: which memories it uses. */
  const writes: (() => Promise<void>)[] = [];
  const contextP = loadContext(admin, userId, (w) => writes.push(w));
  for (const p of [consentP, contextP]) p.catch(() => undefined);

  const raw = await request.text();
  const entry = await entering;
  if (entry instanceof Response) return entry;
  const { test } = entry;
  done("user");
  const refused = await consentP;
  if (refused) return refused;
  done("consent");
  if (raw.length > MAX_BODY) return json(413, { error: "Request too large" });
  let body: {
    sdp?: unknown;
    call?: unknown;
    after?: unknown;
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
  if (!apiKey)
    return json(503, {
      error: test
        ? `${VOICE_NAMES[opts.engine]} cannot start: the key ${KEY_NAMES[opts.engine]} is not set on the server. Tap the mic and we go on with the usual voice.`
        : SAY.off,
      code: "live_voice_off",
    });

  const { requireAIBudget, logAIRequest, estimateTextTokens } = await import("@/lib/ai/log.server");
  const { buildTimeDirective } = await import("@/lib/ai/time-directive");
  const { isNativeAppRequest } = await import("@/lib/native-request");
  const promptP = (async () => {
    const { profile, system, voiceId } = await contextP;
    done("prompt");
    const time = buildTimeDirective({
      localTime: body.localTime,
      timezone: body.timezone,
    }).directive;
    // The iPhone app has no wake alarm (lib/alarm/availability.ts).
    const app = isNativeAppRequest(request.headers)
      ? "\n\nThe user is in the RestPilot iPhone app, which cannot set wake alarms. Never say you set one; tell them to use the Clock app on their iPhone."
      : "";
    return { profile, system: system + time + app, voiceId };
  })();
  const background = (work: Promise<unknown>) => keepAlive(request, work);
  const limitP = enforceRateLimit(userId, { ...RATE_LIMITS.realtime, failClosed: true }).catch(() =>
    json(503, NOT_NOW),
  );
  const firstUsd = bookedUsd(opts.engine, LIVE_LIMITS.BLOCK_SECONDS, 0);
  const bookP = openVoiceCall(admin, userId, opts.engine, engineModel(opts.engine), firstUsd, {
    id: isCallId(body.call) ? body.call : undefined,
    after: isCallId(body.after) ? body.after : undefined,
    books: booksP,
    background,
    allowed: limitP.then((limited) => !limited),
  }).finally(() => done("booked"));
  bookP.catch(() => undefined);
  const [promptR, callR, limited] = await Promise.all([
    promptP.then(
      (value) => ({ value }),
      () => null,
    ),
    bookP.then(
      (value) => ({ value }),
      () => null,
    ),
    limitP,
  ]);
  const opened = callR?.value;
  /** `usd` is 0 only when the voice service has certainly made no call. */
  const release = async (usd: number, facts: Record<string, unknown>) => {
    if (isCall(opened))
      await opened
        .book(0, usd, true, facts)
        .catch(() => console.error("[live] the call stays booked at the most"));
  };
  if (limited || !promptR || opened === undefined) {
    await release(0, { refused: limited ? "rate_limited" : "not_ready" });
    return limited ?? json(503, NOT_NOW);
  }
  if (typeof opened === "string") {
    return json(opened === "replaced" ? 409 : 429, {
      error: SAY[opened],
      code: `live_voice_${opened}`,
    });
  }
  if ("none" in opened) {
    const { plan, limit, reason } = opened.none;
    return plan === "none" || limit === "access"
      ? json(403, accessEndedBody({ reason: reason ?? "ended" }))
      : json(429, { error: SAY.minutes, code: "live_voice_minutes" });
  }
  const voiceCall = opened;
  const maxUsd = LIVE_LIMITS.MAX_CALL_USD[voiceCall.test ? "test" : "customer"];
  const prompt = promptR.value;

  /** The page has given up, or it takes too long. */
  const giveUp = new AbortController();
  const gone = () => giveUp.abort();
  request.signal?.addEventListener("abort", gone, { once: true });
  if (request.signal?.aborted) gone();
  const startedAt = Date.now();
  const connecting = giveUp.signal.aborted
    ? Promise.reject<LiveControl>(Object.assign(new Error(), { code: "cancelled", ran: "no" }))
    : connectEngine(opts.engine, {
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
  let control: LiveControl;
  let late: ReturnType<typeof setTimeout> | undefined;
  try {
    control = await Promise.race([
      connecting,
      new Promise<never>((_, reject) => {
        late = setTimeout(
          () => reject(Object.assign(new Error(), { code: "connect_timeout" })),
          LIVE_LIMITS.CONNECT_SECONDS * 1000,
        );
      }),
    ]);
  } catch (e) {
    giveUp.abort();
    background(connecting.then((c) => c.close()).catch(() => undefined)); // accepted after all: ended
    const err = startError(e);
    // Counted as nothing only when the service has certainly made no call.
    await release({ no: 0, ended: UNHEARD_USD, unknown: firstUsd }[err.ran], {
      refused: err.code,
      status: err.status,
    });
    console.error("[live] start failed", err.status, err.code);
    if (!test && err.code !== "cancelled") {
      const { notifyOwnerAsync } = await import("@/lib/ops/alert.server");
      notifyOwnerAsync({
        severity: "error",
        service: "live-voice",
        message: "start_failed",
        meta: { status: err.status, code: err.code },
      });
    }
    return json(502, {
      error: test
        ? `${VOICE_NAMES[opts.engine]} could not start: the voice service refused (${[err.status, err.code].filter(Boolean).join(" ")}).`
        : SAY.off,
      code: "live_voice_refused",
      // After an unknown result the page does not try again by itself: each try may have made a call.
      retryable: err.ran !== "unknown",
    });
  } finally {
    clearTimeout(late);
    request.signal?.removeEventListener("abort", gone);
  }
  const startMs = (ms.voice = Date.now() - startedAt);
  // First of all the row has to know the call at the provider, so that it can be ended without this server.
  const known = await voiceCall.began(control.created.session.id).catch(() => null);
  if (!known) {
    // The page has no answer, so nobody was heard; it is counted all the same, and at the most when it is
    // not certain that the call is over.
    const over = control.close().catch(() => false);
    background(
      over.then((sure) =>
        release(!direct ? bookedUsd("gateway", 0, 0) : sure ? UNHEARD_USD : firstUsd, {
          refused: "replaced",
        }),
      ),
    );
    return known === null
      ? json(503, { ...NOT_NOW, retryable: false })
      : json(409, { error: SAY.replaced, code: "live_voice_replaced" });
  }
  done("answer");
  for (const write of writes) background(write());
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
    if (!states.length) return heardUser ? booked : UNHEARD_USD; // nobody said anything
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
      return page.emit(e.t === "answer" ? { ...e, ms } : e);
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
