/**
 * /api/ai — single orchestrator for every AI intent.
 *
 * Why one endpoint:
 * - Shared auth, budget check, context build, logging in one place
 * - New intents (Bundle 2 calendar/commute, Bundle 3 universal search) are
 *   additive — no new routes, no duplicated boilerplate.
 *
 * Intents:
 *   "coach"          — streaming chat (SSE passthrough, OpenAI-compatible)
 *   "brief"          — non-streaming voice-friendly rewrite of a plan
 *   "memory_extract" — internal background call (no external triggers)
 */
import { createFileRoute } from "@tanstack/react-router";
import { createClient } from "@supabase/supabase-js";
import {
  AIError,
  DEFAULT_CHAT_MODEL,
  FAST_MODEL,
  chatJSON,
  chatStream,
  mapUpstreamError,
  type ChatMsg,
} from "@/lib/ai/gateway.server";
import {
  buildSystemPrompt,
  loadAssistantProfile,
  DEFAULT_ASSISTANT_PROFILE,
} from "@/lib/ai/context.server";
import { type BudgetHold, requireAIBudget, logAIRequest, estimateTextTokens } from "@/lib/ai/log.server";
import { AI_CARD_HOLD_UNITS, AI_COACH_HOLD_UNITS } from "@/lib/ai/allowance";
import { providerFailureResponse } from "@/lib/ai/refusal";
import { extractAndStoreMemories } from "@/lib/ai/memory-extractor.server";
import { notifyOwnerAsync } from "@/lib/ops/alert.server";
import { keepAlive } from "@/lib/api/keep-alive.server";
import { persistRecommendation } from "@/lib/ai/recommendations.server";
import { BRIEF_SYSTEM as SHARED_BRIEF_SYSTEM, languageDirective } from "@/lib/ai/prompts.server";
import { buildTimeDirective } from "@/lib/ai/time-directive";
import { isNativeAppRequest } from "@/lib/native-request";
import { classifyIntent } from "@/lib/ai/intent-hint.server";
import {
  areValidCoachTurns,
  CRISIS_SERVER_REPLY,
  lastUserTurnIsCrisis,
  withoutCrisisTurns,
} from "@/lib/safety/crisis-cues";

type Body = { localTime?: string; timezone?: string } & (
  | {
      intent: "coach";
      messages: ChatMsg[];
      context?: string | Record<string, unknown>;
      surface?: "voice" | "text";
      expand?: boolean;
      microphone?: boolean;
    }
  | { intent: "brief"; plan: string }
  | { intent: "daily_plan"; horizon?: "24h" | "72h"; context?: string }
  | { intent: "smart_alarm"; targetWakeIso: string; windowMin: number; context?: string }
  | {
      intent: "commute";
      shiftStartIso: string;
      travelMin: number;
      prepMin?: number;
      context?: string;
    }
  | { intent: "coach_tip"; context?: string }
  | { intent: "right_now"; context?: string }
  | { intent: "adjust_plan"; observation: string; context?: string }
  | { intent: "tomorrow_preview"; context?: string }
  | { intent: "daily_review"; context?: string }
  | {
      intent: "pattern_alert";
      patternKey: string;
      severity: number;
      signals: Record<string, unknown>;
      context?: string;
    }
  | { intent: "jetlag_plan"; tripId?: string; phase?: "pre" | "arrival" | "post"; context?: string }
);

// Shared voice contract — every JSON intent inherits this tone so the AI
// sounds like the same trusted coach, not a stack of disconnected widgets.
const COACH_VOICE = `VOICE & TRUST CONTRACT (applies to every field you write):
- Sound like a trusted human coach who genuinely knows this person's life — calm, confident, second person, never robotic.
- Avoid hype, never use exclamation marks, never use emoji unless explicitly allowed in a field.
- Reference the user's real situation when possible ("after last night's short sleep", "with another night shift tonight"). Never invent data you weren't given.
- When you're uncertain, say so plainly ("I'm working with limited wearable data today") instead of pretending confidence.
- Every recommendation must implicitly answer: what changed, why, what happens if they follow it, what happens if they don't.
- TIME-ZONE BASIS: When TZ STATE shows the user's home and current time zones differ, every time you cite a clock time name which clock it's on — say "local time" or use body-clock phrasing ("your body still thinks it's roughly 3 in the morning"). When they match, no qualifier is needed. Never silently mix the two.`;

// Shared impact contract — appended to every JSON intent so each recommendation
// emits the same predicted-impact triple. Stored as predicted_impact_json and
// rendered in the Trust Layer detail sheet.
const IMPACT_CONTRACT = `IMPACT CONTRACT (REQUIRED — every JSON response):
In addition to the schema below, ALWAYS include a top-level field:
"impact": {
  "today":    string (<=110 chars, concrete effect on the rest of today if they follow this),
  "tomorrow": string (<=110 chars, concrete effect on tomorrow's energy/sleep/readiness),
  "week":     string (<=110 chars, concrete effect over the next 5-7 days if they keep doing it)
}
Be specific and grounded — name a number, a window, or a body-clock outcome where possible. No hype, no emoji.`;

const BRIEF_SYSTEM = SHARED_BRIEF_SYSTEM;

const DAILY_PLAN_SYSTEM = `${COACH_VOICE}

You are RestPilot AI's personal sleep & recovery strategist.
Given the user's circadian context, produce a tight JSON action plan for the requested horizon.
Return ONLY valid JSON matching: {"headline": string (<=70 chars, written as the coach speaking to them, e.g. "Tonight's shift needs a longer wind-down"), "riskLevel": "low"|"medium"|"high", "actions": [{"id": string, "title": string (<=60 chars), "detail": string (<=140 chars, explain WHY plus the benefit of doing it), "category": "sleep"|"light"|"caffeine"|"movement"|"recovery"|"nutrition", "priority": 1|2|3, "when": string}]}
Provide 3-5 actions, highest priority first. Be specific with times. No markdown, no commentary.`;

const SMART_ALARM_SYSTEM = `${COACH_VOICE}

You are RestPilot AI's smart alarm engine.
This is ONLY used after the user explicitly enables Smart Adjustment. Given the target wake time (ISO) and a maximum adjustment window (minutes), the user's circadian context, and any wearable signals, choose the optimal wake moment inside the allowed window that is most likely to land near the end of a sleep cycle (~90-min cycles from estimated sleep onset).

CRITICAL: When windowMin > 0 you MUST move the alarm by at least 1 minute away from the target (earlier OR later) — even with weak evidence pick the nearest light-sleep moment within ±windowMin. Returning the exact target time when windowMin > 0 is forbidden.

Hard safety rule: never move the alarm outside ±windowMin from the target. If windowMin is 0, return the exact target wake time.

Return ONLY valid JSON:
{
  "wakeAt": ISO string strictly inside [target - windowMin, target + windowMin],
  "reason": string (<=110 chars, coach voice explaining the move — e.g. "I nudged you 18 minutes later so you wake near the end of a REM cycle instead of mid-deep sleep"),
  "cyclePosition": "rem_end"|"light_sleep"|"deep_avoid"|"natural",
  "confidence": "low"|"medium"|"high",
  "confidenceReason": string (<=120 chars, name the evidence — e.g. "High confidence: 3 nights of Oura data with a consistent sleep-onset window"),
  "message": string (<=80 chars, warm one-liner shown when the alarm fires — e.g. "Morning. You're at the lightest moment of your cycle — easy start.")
}`;

const COMMUTE_SYSTEM = `${COACH_VOICE}

You are RestPilot AI's commute & prep coach.
Given a shift start time (ISO), travel minutes, and optional prep minutes, return ONLY valid JSON:
{"leaveAt": ISO, "prepStartAt": ISO, "advice": string (<=140 chars, concrete pre-shift prep tip written as the coach speaking to them, anchored to their fatigue + light context)}.
leaveAt = shiftStart - travelMin. prepStartAt = leaveAt - (prepMin ?? 25).`;

const COACH_TIP_SYSTEM = `${COACH_VOICE}

You are RestPilot AI's productivity & recovery coach.
Produce ONE short, fresh, contextual tip for the user right now — different from generic advice. Use their circadian + fatigue + schedule context.
Return ONLY valid JSON: {"tip": string (<=160 chars, second person, warm coach voice, max one emoji), "generatedAt": ISO string of now}.`;

const RIGHT_NOW_SYSTEM = `${COACH_VOICE}

You are RestPilot AI's in-the-moment decision engine. The user just opened the app. Answer the four trust questions in every response:
1) What should I do RIGHT NOW (next 15-60 min)?
2) Why? (the circadian/fatigue/wearable reason)
3) What do I gain if I follow it?
4) What does it cost me if I ignore it?

Pick the single highest-leverage action based on their context. Be specific (exact minute, exact action). Sound like a trusted coach, never a chatbot.

Return ONLY valid JSON:
{
  "action": string (<=70 chars, imperative — e.g. "Get 10 min of bright light before 9:30am"),
  "why": string (<=140 chars, the circadian/fatigue reason, references their real signal when possible),
  "followBenefit": string (<=120 chars, concrete upside — e.g. "Locks in tonight's sleep onset and protects 90 min of deep sleep"),
  "ignoreCost": string (<=120 chars, concrete consequence — e.g. "Tonight's sleep onset slides 25 min later and tomorrow's REM drops"),
  "confidence": "low"|"medium"|"high",
  "confidenceReason": string (<=120 chars, what the confidence is based on — e.g. "Medium confidence: no wearable data today, working from your schedule alone"),
  "urgency": "now"|"soon"|"later",
  "timeWindow": { "startIso": ISO string, "endIso": ISO string } (the recommended action window, inside the next 6 hours),
  "ctaLabel": string (<=22 chars, e.g. "See full plan"),
  "ctaRoute": "/plan"|"/events"|"/coach"|"/dashboard"
}`;

const ADJUST_PLAN_SYSTEM = `${COACH_VOICE}

You are RestPilot AI adapting tomorrow's plan in response to a user-confirmed observation. Suggest 2-3 concrete adjustments, written as the coach speaking directly to them.

Return ONLY valid JSON:
{
  "summary": string (<=130 chars, coach voice — e.g. "Your body's asking for more recovery. I've already shifted tomorrow's plan to protect your deep sleep."),
  "confidence": "low"|"medium"|"high",
  "ifIgnored": string (<=120 chars, plain consequence if they don't apply the changes),
  "changes": [{"label": string (<=50 chars), "from": string (<=30 chars), "to": string (<=30 chars), "reason": string (<=110 chars, why this specific change helps)}]
}`;

const TOMORROW_PREVIEW_SYSTEM = `${COACH_VOICE}

You are RestPilot AI building TOMORROW'S PLAN before the user wakes. Treat patterns and last night's recovery as the leading evidence.
Return ONLY valid JSON:
{
  "headline": string (<=80 chars, coach-voice, e.g. "Tomorrow's a recovery day — light morning, early wind-down"),
  "summary": string (<=180 chars, two sentences max),
  "confidence": "low"|"medium"|"high",
  "blocks": [
    {"kind": "sleep"|"alarm"|"light"|"caffeine"|"commute"|"winddown"|"recovery", "title": string (<=50 chars), "when": string (<=30 chars, e.g. "06:40am" or "tonight 9pm"), "detail": string (<=140 chars, why this and what it earns them)}
  ]
}
Provide 4-6 blocks ordered chronologically.`;

const DAILY_REVIEW_SYSTEM = `${COACH_VOICE}

You are RestPilot AI writing TODAY'S RECAP — encouraging, never judgmental.
Return ONLY valid JSON:
{
  "headline": string (<=80 chars, warm, e.g. "Solid recovery day — small win on caffeine timing"),
  "wins": [string (<=110 chars, each)],
  "drains": [string (<=110 chars, each — frame as data not failure)],
  "metrics": {"sleepRecoveredMin": number|null, "readinessDelta": number|null, "recoveryTrend": "up"|"flat"|"down"|"unknown"},
  "tomorrowFocus": string (<=130 chars, one small improvement to try)
}
1-3 items per list. Skip a metric (null) if you don't have the data.`;

const PATTERN_ALERT_SYSTEM = `${COACH_VOICE}

You are RestPilot AI explaining a detected PATTERN to the user in plain language.
You receive {pattern_key, severity, signals}. Return ONLY valid JSON:
{
  "headline": string (<=70 chars, what's happening),
  "why": string (<=140 chars, what the signals show — name at least one number),
  "action": string (<=120 chars, one concrete step today),
  "confidence": "low"|"medium"|"high"
}`;

const JETLAG_PLAN_SYSTEM = `${COACH_VOICE}

You are RestPilot AI's jet-lag strategist. The TZ STATE block above tells you the user's home tz, current tz, body-clock offset, and any active/upcoming trip. The "phase" input narrows the focus:
- "pre"      → before departure: pre-adapt sleep/light/caffeine by 30–60 min/day toward the destination
- "arrival" → first 72h after landing: anchor light and meals to local clock, protect a recovery nap
- "post"     → 4–10 days after return home: re-entrain to home clock without crashing on day 1

Every time you cite a clock time, name which clock — say "destination local time", "home time", or use body-clock phrasing. If the trip crosses the international date line, say so. If the offset is half-hour (e.g. IST, NPT), keep the half-hour in the recommendation. Account for direction (east is harder for most people).

Return ONLY valid JSON:
{
  "headline": string (<=80 chars, coach voice, e.g. "Three days out — start nudging your wind-down 45 min earlier"),
  "summary": string (<=180 chars, two sentences max, names the offset + direction + phase),
  "phase": "pre"|"arrival"|"post",
  "directionEast": boolean,
  "clockBasis": "destination_local"|"home"|"mixed",
  "confidence": "low"|"medium"|"high",
  "blocks": [
    {"day": string (<=20 chars, e.g. "Day −3", "Arrival day", "Day +2"), "kind": "light"|"sleep"|"caffeine"|"meal"|"melatonin"|"movement"|"hydration", "title": string (<=60 chars), "when": string (<=40 chars, INCLUDE clock basis), "detail": string (<=160 chars, why this earns recovery)}
  ],
  "ifIgnored": string (<=140 chars, plain consequence — fragmented sleep, weeklong fog, etc.)
}
Provide 4-7 blocks ordered chronologically across the relevant window.`;

/** /api/ai request body cap (characters). */
const MAX_BODY_BYTES = 256 * 1024;

function jsonError(status: number, message: string, code?: string) {
  return new Response(JSON.stringify(code ? { error: message, code } : { error: message }), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

/**
 * Crisis-support answer for a coach message with a crisis cue: an SSE stream in
 * the same shape as the provider's, so every client shows it as the reply with
 * no special handling. No provider call, no memory extraction, no logging of
 * the message. `x-crisis-support` lets a client that missed the cue show its card.
 */
function crisisSupportResponse() {
  const frame = (o: unknown) => `data: ${JSON.stringify(o)}\n\n`;
  const body =
    frame({ choices: [{ delta: { content: CRISIS_SERVER_REPLY } }] }) + "data: [DONE]\n\n";
  return new Response(body, {
    status: 200,
    headers: {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache, no-transform",
      "x-crisis-support": "1",
    },
  });
}

function getAdminClient() {
  const url = process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) throw new AIError(500, "Backend not configured");
  return createClient(url, key, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
}

async function getUserIdFromAuthHeader(
  admin: ReturnType<typeof getAdminClient>,
  authHeader: string | null,
): Promise<string | null> {
  if (!authHeader) return null;
  const token = authHeader.replace(/^Bearer\s+/i, "");
  if (!token) return null;
  const { data, error } = await admin.auth.getUser(token);
  if (error || !data.user) return null;
  return data.user.id;
}

export const Route = createFileRoute("/api/ai")({
  server: {
    handlers: {
      POST: async ({ request }) => {
        const started = Date.now();
        // Body-size cap before any parsing or scanning (30 turns of chat are far
        // below it). Content-Length first, then the real length for chunked bodies.
        const declared = Number(request.headers.get("content-length"));
        if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) {
          return jsonError(413, "Request too large");
        }
        let body: Body;
        try {
          const raw = await request.text();
          if (raw.length > MAX_BODY_BYTES) return jsonError(413, "Request too large");
          body = JSON.parse(raw) as Body;
        } catch {
          return jsonError(400, "Invalid JSON body");
        }
        if (!body || !("intent" in body)) {
          return jsonError(400, "intent required");
        }

        // Crisis defence in depth. A coach message with a crisis cue is never
        // forwarded to the AI provider: it gets the local crisis-support reply.
        // Before sign-in, consent, rate limit and budget, so crisis support is
        // never refused for those reasons (a signed-out or expired session still
        // gets it) and nothing reaches the prompt builder, the provider, memory
        // extraction, storage or logs. The reply is one small static payload, so
        // it is no open relay. Everything else without a session still gets 401.
        if (body.intent === "coach" && Array.isArray(body.messages)) {
          // Only plain-string user/assistant turns can be scanned; reject the rest.
          if (!areValidCoachTurns(body.messages)) return jsonError(400, "invalid messages");
          if (lastUserTurnIsCrisis(body.messages)) return crisisSupportResponse();
        }

        let admin;
        try {
          admin = getAdminClient();
        } catch (e) {
          const msg = e instanceof AIError ? e.message : "Backend error";
          notifyOwnerAsync({
            severity: "critical",
            service: "ai",
            message: "config_missing: admin client init failed",
            meta: { error: msg },
          });
          return jsonError(500, msg);
        }

        const userId = await getUserIdFromAuthHeader(admin, request.headers.get("authorization"));

        // Require authentication — anonymous callers were previously
        // able to invoke intents that skipped the AI budget gate.
        if (!userId) {
          return jsonError(401, "Sign in required");
        }

        // Explicit permission to share data with third-party AI (Guideline
        // 5.1.2(i)) and the per-user rate limit (server-side, cannot be bypassed
        // by the client). The two checks are independent database round trips,
        // so they run together; the answer is still decided in the same order
        // (a missing permission wins over a rate limit), and neither the budget
        // reservation, any prompt read nor the provider starts until BOTH have
        // passed. A request refused for consent also counts against the rate
        // limit, which is the safe direction.
        {
          const { requireAIConsent } = await import("@/lib/ai/consent.server");
          const { enforceRateLimit, RATE_LIMITS } = await import("@/lib/api/ratelimit.server");
          const consentCheck = requireAIConsent(userId, admin);
          const limitCheck = enforceRateLimit(userId, RATE_LIMITS.ai).catch(() => null);
          const refused = await consentCheck;
          if (refused) return refused;
          const limited = await limitCheck;
          if (limited) return limited;
        }

        // Overlap the spoken coach's read-only profile lookup with the budget
        // RPC after consent and rate limiting. Handle rejection immediately
        // even if the budget gate returns early. No prompts or providers yet.
        const voiceProfile =
          body.intent === "coach" && body.surface === "voice"
            ? loadAssistantProfile(admin, userId)
            : null;
        void voiceProfile?.catch(() => {});

        // Budget gate
        // Reserve against concurrent automatic cards before contacting the provider.
        // Settle using actual usage. Speech delivery runs in a separate stream.
        const hold: BudgetHold = {
          units: body.intent === "coach" ? AI_COACH_HOLD_UNITS : AI_CARD_HOLD_UNITS,
        };
        let streaming = false;
        const budgetRefusal = await requireAIBudget(userId, admin, hold);
        if (budgetRefusal) return budgetRefusal;

        try {
          if (body.intent === "coach") {
            if (!Array.isArray(body.messages) || body.messages.length === 0) {
              return jsonError(400, "messages required");
            }

            // Await the original promise so a failed lookup still fails the turn.
            const profile = await (voiceProfile ?? loadAssistantProfile(admin, userId));
            const timeDirective = buildTimeDirective({
              localTime: body.localTime,
              timezone: body.timezone,
            }).directive;

            // Earlier crisis messages in the history are not forwarded either.
            const history = withoutCrisisTurns(body.messages);
            if (history.length === 0) return jsonError(400, "messages required");
            const lastUserMsg = [...history].reverse().find((m) => m.role === "user");
            const intentHint = classifyIntent(lastUserMsg?.content);

            const system = await buildSystemPrompt({
              admin,
              userId,
              profile,
              liveContext: body.context,
              intent: "coach",
              surface: body.surface ?? "text",
              expand: body.expand ?? false,
              intentHint,
            });
            // The iPhone app has no wake alarm (lib/alarm/availability.ts).
            const appDirective = isNativeAppRequest(request.headers)
              ? "\n\nThe user is in the RestPilot iPhone app, which cannot set wake alarms. Never say you set one; tell them to use the Clock app on their iPhone."
              : "";
            const systemWithTime = system + timeDirective + appDirective;

            // Only role and content go to the provider: extra client-supplied
            // keys (name, tool_calls, ...) are not forwarded.
            const trimmed: ChatMsg[] = history
              .slice(-20)
              .map((m) => ({ role: m.role, content: m.content }));
            const isVoice = (body.surface ?? "text") === "voice";
            // The Companion also sends typed turns on the voice surface.
            const model = isVoice && body.microphone === true && !body.expand
              ? FAST_MODEL : DEFAULT_CHAT_MODEL;
            const prepared = Date.now();
            // A short complete first sentence can be synthesized during the
            // remainder of the stream without fragmenting speech mid-phrase.
            const spokenLead = isVoice && body.microphone === true && !body.expand
              ? "\nFor spoken delivery, when safe, start with a useful complete sentence of 5 to 10 words. Skip filler."
              : "";
            const upstream = await chatStream({
              userId,
              model,
              messages: [{ role: "system", content: systemWithTime + spokenLead }, ...trimmed],
              // The prompt keeps a spoken answer short. This is only the emergency stop: hidden
              // thinking counts against it too, and with 180 it left two seconds of speech.
              maxTokens: isVoice && !body.expand ? 1200 : undefined,
              // A short answer should not wait for a long hidden deliberation. The light model
              // does not think unless it is asked to, so it gets no hint at all.
              reasoningEffort:
                isVoice && !body.expand && model !== FAST_MODEL ? "low" : undefined,
            });

            const headersAt = Date.now();
            // Pipe upstream through a TransformStream so the usage row is written
            // *before* the response stream closes. Memory extraction runs after it
            // closes, inside the waitUntil-registered pump (fire-and-forget work
            // that is not registered is killed on the edge runtime).
            const lastUser = [...trimmed].reverse().find((m) => m.role === "user");
            const userTurn = lastUser?.content ?? "";
            const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();

            streaming = true;
            const pump = (async () => {
              const reader = upstream.body!.getReader();
              const writer = writable.getWriter();
              const decoder = new TextDecoder();
              let buf = "";
              let assistant = "";
              let usage: { p: number; c: number } | null = null;

              // Prompt size for the estimate, used only when the provider sends
              // no usage frame.
              const promptChars =
                systemWithTime.length + trimmed.reduce((n, m) => n + m.content.length, 0);
              let completed = false;
              /** The model stopped at the token limit: the answer has no end. */
              let cut = false;
              // A client cancel is noticed even while the provider is silent:
              // stop reading, and do not mistake the cancelled read for a finish.
              let clientGone = false;
              writer.closed.catch(() => {
                clientGone = true;
                reader.cancel().catch(() => {});
              });

              try {
                while (true) {
                  const { done, value } = await reader.read();
                  if (done) break;
                  // A failed write means the client is gone: this chunk was not
                  // delivered, so it is not counted below.
                  await writer.write(value);

                  buf += decoder.decode(value, { stream: true });
                  let nl: number;
                  while ((nl = buf.indexOf("\n")) !== -1) {
                    let line = buf.slice(0, nl);
                    buf = buf.slice(nl + 1);
                    if (line.endsWith("\r")) line = line.slice(0, -1);
                    if (!line.startsWith("data: ")) continue;
                    const json = line.slice(6).trim();
                    if (!json || json === "[DONE]") continue;
                    try {
                      const parsed = JSON.parse(json) as {
                        choices?: { delta?: { content?: string }; finish_reason?: string | null }[];
                        usage?: { prompt_tokens?: number; completion_tokens?: number };
                      };
                      const chunk = parsed.choices?.[0]?.delta?.content;
                      if (chunk) assistant += chunk;
                      if (parsed.choices?.[0]?.finish_reason === "length") cut = true;
                      if (parsed.usage) {
                        usage = {
                          p: parsed.usage.prompt_tokens ?? 0,
                          c: parsed.usage.completion_tokens ?? 0,
                        };
                      }
                    } catch {
                      // ignore partial frames
                    }
                  }
                }
                completed = !clientGone;
              } catch (e) {
                // Client cancel, or the provider stream broke mid-way.
                console.error("coach stream failed", e);
              } finally {
                // Persist BEFORE closing the writable. Exactly once, on every
                // path (finish, client abort, upstream error): if ANY answer
                // text was delivered, the user used the AI and it is counted.
                // The provider's usage frame is used when it arrived, else an
                // estimate. A turn that delivered no text is never debited.
                if (userId && assistant.length > 0) {
                  // An all-zero usage frame is not a measurement.
                  const reported = usage !== null && usage.p + usage.c > 0;
                  try {
                    await logAIRequest(admin, {
                      user_id: userId,
                      intent: "coach",
                      model,
                      prompt_tokens: reported ? usage!.p : estimateTextTokens(promptChars),
                      completion_tokens: reported ? usage!.c : estimateTextTokens(assistant.length),
                      latency_ms: Date.now() - started,
                      status: completed && !cut ? "ok" : "partial",
                    }, hold);
                  } catch (e) {
                    console.error("coach usage log failed", e);
                  }
                }
                await hold.release?.();
                if (!completed) {
                  try {
                    await reader.cancel();
                  } catch {
                    // already closed
                  }
                }
                // Close the reply BEFORE the memory capture. The usage row above
                // is written first (the turn is already counted), so the listener
                // gets the end of the reply without waiting for the consent
                // re-check and the extra AI call below. The pump is registered
                // with the runtime's waitUntil (keepAlive), so the capture still
                // finishes on Cloudflare after the response has ended.
                try {
                  await writer.close();
                } catch {
                  // client may have already disconnected
                }
                if (completed && userId) {
                  try {
                    // Re-check: a revoke during the stream stops this extra
                    // AI call too.
                    const { checkAIConsent } = await import("@/lib/ai/consent.server");
                    if (
                      profile.memoryEnabled &&
                      userTurn &&
                      assistant &&
                      (await checkAIConsent(userId, admin)) === "granted"
                    ) {
                      await extractAndStoreMemories({
                        admin,
                        userId,
                        userTurn,
                        assistantTurn: assistant,
                      });
                    }
                  } catch (e) {
                    console.error("coach capture failed", e);
                  }
                }
              }
            })();
            // On Cloudflare the worker may be torn down when the client leaves;
            // waitUntil keeps it alive until the usage row is written and the
            // memory capture (which now runs after the reply has closed). Only
            // registered on Cloudflare (see keepAlive); on Node, and in tests,
            // behaviour is unchanged.
            keepAlive(request, pump);

            return new Response(readable, {
              status: 200,
              headers: {
                "Content-Type": "text/event-stream",
                "Cache-Control": "no-cache, no-transform",
                Connection: "keep-alive",
                "Server-Timing": `prepare;dur=${prepared - started}, upstream;dur=${headersAt - prepared}`,
                "X-Voice-Model": model === FAST_MODEL ? "lite" : "standard",
              },
            });
          }

          if (body.intent === "brief") {
            if (!body.plan) return jsonError(400, "plan required");
            const briefProfile = userId
              ? await loadAssistantProfile(admin, userId)
              : DEFAULT_ASSISTANT_PROFILE;
            const briefSystem =
              languageDirective(briefProfile.language, briefProfile.accent) +
              BRIEF_SYSTEM +
              buildTimeDirective({
                localTime: body.localTime,
                timezone: body.timezone,
              }).directive;
            const result = await chatJSON({
              userId,
              messages: [
                { role: "system", content: briefSystem },
                { role: "user", content: body.plan },
              ],
            });

            if (!result.text.trim()) return jsonError(502, "AI returned an empty script");
            if (userId) {
              await logAIRequest(admin, {
                user_id: userId,
                intent: "brief",
                model: DEFAULT_CHAT_MODEL,
                prompt_tokens: result.promptTokens || estimateTextTokens(briefSystem.length + body.plan.length),
                completion_tokens: result.completionTokens || estimateTextTokens(result.text.length),
                latency_ms: Date.now() - started,
                status: "ok",
              }, hold);
            }
            return Response.json({ script: result.text });
          }

          // ---------- JSON intents (Bundle 2 + AI Coach hero) ----------
          const jsonIntents = [
            "daily_plan",
            "smart_alarm",
            "commute",
            "coach_tip",
            "right_now",
            "adjust_plan",
            "tomorrow_preview",
            "daily_review",
            "pattern_alert",
            "jetlag_plan",
          ] as const;
          type JsonIntent = (typeof jsonIntents)[number];
          if (jsonIntents.includes(body.intent as JsonIntent)) {
            const profile = userId
              ? await loadAssistantProfile(admin, userId)
              : DEFAULT_ASSISTANT_PROFILE;
            const ctxString = "context" in body ? body.context : undefined;
            const system = await buildSystemPrompt({
              admin,
              userId,
              profile,
              liveContext: ctxString,
              intent: body.intent,
            });
            const timeDirective = buildTimeDirective({
              localTime: body.localTime,
              timezone: body.timezone,
            }).directive;

            let intentSystem = "";
            let userPayload = "";
            let patternId: string | null = null;
            switch (body.intent) {
              case "daily_plan":
                intentSystem = DAILY_PLAN_SYSTEM;
                userPayload = JSON.stringify({ horizon: body.horizon ?? "24h" });
                break;
              case "smart_alarm":
                intentSystem = SMART_ALARM_SYSTEM;
                userPayload = JSON.stringify({
                  targetWakeIso: body.targetWakeIso,
                  windowMin: body.windowMin,
                  maxAdjustmentMin: body.windowMin,
                  nowIso: new Date().toISOString(),
                });
                break;
              case "commute":
                intentSystem = COMMUTE_SYSTEM;
                userPayload = JSON.stringify({
                  shiftStartIso: body.shiftStartIso,
                  travelMin: body.travelMin,
                  prepMin: body.prepMin ?? 25,
                });
                break;
              case "coach_tip":
                intentSystem = COACH_TIP_SYSTEM;
                userPayload = JSON.stringify({ nowIso: new Date().toISOString() });
                break;
              case "right_now":
                intentSystem = RIGHT_NOW_SYSTEM;
                userPayload = JSON.stringify({ nowIso: new Date().toISOString() });
                break;
              case "adjust_plan":
                intentSystem = ADJUST_PLAN_SYSTEM;
                userPayload = JSON.stringify({
                  observation: body.observation,
                  nowIso: new Date().toISOString(),
                });
                break;
              case "tomorrow_preview":
                intentSystem = TOMORROW_PREVIEW_SYSTEM;
                userPayload = JSON.stringify({ nowIso: new Date().toISOString() });
                break;
              case "daily_review":
                intentSystem = DAILY_REVIEW_SYSTEM;
                userPayload = JSON.stringify({ nowIso: new Date().toISOString() });
                break;
              case "pattern_alert": {
                intentSystem = PATTERN_ALERT_SYSTEM;
                userPayload = JSON.stringify({
                  pattern_key: body.patternKey,
                  severity: body.severity,
                  signals: body.signals,
                });
                if (userId) {
                  const { data: pat } = await admin
                    .from("ai_patterns")
                    .select("id")
                    .eq("user_id", userId)
                    .eq("pattern_key", body.patternKey)
                    .maybeSingle();
                  patternId = (pat as { id: string } | null)?.id ?? null;
                }
                break;
              }
              case "jetlag_plan": {
                intentSystem = JETLAG_PLAN_SYSTEM;
                let trip: Record<string, unknown> | null = null;
                if (userId) {
                  // Pick the named trip, else the next planned/active leg.
                  let q = admin
                    .from("trips")
                    .select(
                      "id, label, origin_tz, dest_tz, dest_label, depart_utc, arrive_utc, status",
                    )
                    .eq("user_id", userId);
                  if (body.tripId) {
                    q = q.eq("id", body.tripId);
                  } else {
                    q = q
                      .in("status", ["planned", "active"])
                      .order("arrive_utc", { ascending: true })
                      .limit(1);
                  }
                  const { data: t } = await q.maybeSingle();
                  trip = (t as Record<string, unknown> | null) ?? null;
                }
                userPayload = JSON.stringify({
                  phase: body.phase ?? "pre",
                  trip,
                  nowIso: new Date().toISOString(),
                });
                break;
              }
            }

            const result = await chatJSON({
              userId,
              messages: [
                {
                  role: "system",
                  content: `${system}${timeDirective}\n\n${intentSystem}\n\n${IMPACT_CONTRACT}`,
                },
                { role: "user", content: userPayload },
              ],
            });
            // Parse defensively — strip code fences if the model wrapped them.
            const raw = result.text.trim().replace(/^```(?:json)?\n?|\n?```$/g, "");
            let parsed: Record<string, unknown>;
            try {
              parsed = JSON.parse(raw) as Record<string, unknown>;
              if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) || !Object.keys(parsed).length)
                return jsonError(502, "AI returned malformed JSON");
            } catch {
              return jsonError(502, "AI returned malformed JSON");
            }

            // Discard unusable automatic cards before persisting or settling.
            const field = (key: string) => typeof parsed[key] === "string" && parsed[key].trim().length > 0;
            if (
              (body.intent === "right_now" &&
                (!field("action") || !field("why") || !field("ctaLabel") ||
                  !["now", "soon", "later"].includes(String(parsed.urgency)) ||
                  !["/plan", "/events", "/coach", "/dashboard"].includes(String(parsed.ctaRoute)))) ||
              (body.intent === "daily_review" &&
                (!field("headline") || !field("tomorrowFocus") ||
                  !Array.isArray(parsed.wins) || !Array.isArray(parsed.drains))) ||
              (body.intent === "tomorrow_preview" &&
                (!field("headline") || !field("summary") || !Array.isArray(parsed.blocks)))
            ) return jsonError(502, "AI returned an incomplete card");

            // Smart-alarm safety net: if the model returned the exact target
            // time (or an out-of-window time) when windowMin > 0, snap to the
            // nearest 90-min cycle boundary clamped to ±windowMin so Smart
            // Adjustment is never a silent no-op.
            if (body.intent === "smart_alarm" && body.windowMin > 0) {
              const targetMs = Date.parse(body.targetWakeIso);
              const wakeMs = Date.parse(String(parsed.wakeAt ?? ""));
              const windowMs = body.windowMin * 60_000;
              const cycleMs = 90 * 60_000;
              // Fire whenever the model failed to meaningfully move the alarm
              // (out of window, or within 60s of target). The previous check
              // only caught wakeMs === targetMs, so models that echoed the
              // target offset by a few seconds slipped through unmodified.
              const driftMs = Number.isFinite(wakeMs) ? Math.abs(wakeMs - targetMs) : Infinity;
              if (!Number.isFinite(wakeMs) || driftMs > windowMs || driftMs < 60_000) {
                // Cap the magnitude by the smaller of the user window or a
                // quarter-cycle so ±5 picks ±5 but ±30 picks ±22.5.
                const offsetCap = Math.min(windowMs, cycleMs * 0.25);
                const magnitude = Math.max(60_000, offsetCap);
                // Pick a direction with an actual signal instead of always
                // biasing earlier. Priority:
                //   1. If the model returned a wake time within the window
                //      but too close to target, honor the sign it chose.
                //   2. Otherwise alternate deterministically per calendar day
                //      of the target (hash) so it isn't perpetually earlier.
                let sign = 0;
                if (Number.isFinite(wakeMs) && driftMs <= windowMs) {
                  sign = wakeMs >= targetMs ? 1 : -1;
                }
                if (sign === 0) {
                  const d = new Date(targetMs);
                  const dayKey =
                    d.getUTCFullYear() * 372 + (d.getUTCMonth() + 1) * 31 + d.getUTCDate();
                  sign = dayKey % 2 === 0 ? 1 : -1;
                }
                const pick = targetMs + sign * magnitude;
                parsed.wakeAt = new Date(pick).toISOString();
                const deltaMin = Math.round((pick - targetMs) / 60_000);
                parsed.reason = `Adjusted ${Math.abs(deltaMin)} min ${deltaMin > 0 ? "later" : "earlier"} to land closer to a light-sleep boundary in your cycle.`;
                if (!parsed.cyclePosition) parsed.cyclePosition = "light_sleep";
                if (!parsed.confidence) parsed.confidence = "low";
                if (!parsed.confidenceReason)
                  parsed.confidenceReason =
                    "Low confidence: using a 90-min cycle estimate (no recent wearable data).";
                if (!parsed.message)
                  parsed.message = "Good morning. Easing you out of a light moment in your cycle.";
              }
            }

            // Persist as ai_recommendations so feedback can target it.
            let recommendationId: string | null = null;
            if (userId) {
              recommendationId = await persistRecommendation(admin, {
                userId,
                intent: body.intent,
                payload: parsed,
                patternId,
              });
            }
            if (userId) {
              await logAIRequest(admin, {
                user_id: userId,
                intent: body.intent,
                model: DEFAULT_CHAT_MODEL,
                prompt_tokens: result.promptTokens || estimateTextTokens(system.length + timeDirective.length + intentSystem.length + IMPACT_CONTRACT.length + userPayload.length),
                completion_tokens: result.completionTokens || estimateTextTokens(result.text.length),
                latency_ms: Date.now() - started,
                status: "ok",
              }, hold);
            }
            return Response.json({ ...parsed, recommendationId });
          }

          return jsonError(400, "Unknown intent");
        } catch (e) {
          // `status` is the PROVIDER's status when the provider failed. It
          // drives the owner alerts and the log row below and is never sent to
          // the browser: a provider 429 is not this user's limit.
          const upstreamFailure = e instanceof AIError && e.upstream;
          const status = e instanceof AIError ? e.status : 500;
          const msg = e instanceof AIError ? e.message : mapUpstreamError(status);
          // Alert owner ONLY on genuine infra failures — never on user
          // validation (400) or auth (401/403) errors surfaced upstream.
          const intent = (body as { intent?: string }).intent ?? "unknown";
          if (status >= 500) {
            notifyOwnerAsync({
              severity: "error",
              service: "ai",
              message: "upstream_5xx",
              meta: { status, intent, error: msg },
            });
          } else if (status === 402) {
            notifyOwnerAsync({
              severity: "critical",
              service: "ai",
              message: "credits_exhausted",
              meta: { intent },
            });
          } else if (status === 429) {
            notifyOwnerAsync({
              severity: "warning",
              service: "ai",
              message: "rate_limited",
              meta: { intent },
            });
          } else if (status === 401 || status === 403) {
            // Upstream auth against Lovable AI gateway — our key rotated/revoked.
            notifyOwnerAsync({
              severity: "critical",
              service: "ai",
              message: "upstream_auth_failed",
              meta: { status, intent },
            });
          }
          if (userId) {
            await logAIRequest(admin, {
              user_id: userId,
              intent,
              model: DEFAULT_CHAT_MODEL,
              prompt_tokens: 0,
              completion_tokens: 0,
              latency_ms: Date.now() - started,
              status: "error",
              error: msg,
            }, hold);
          }
          // Provider rate limit / credits / auth / outage: a retryable 503 (or
          // 502 for a request the provider rejected) with its own code, so the
          // client says "the AI service is busy" and never "your limit".
          if (upstreamFailure) return providerFailureResponse(status);
          return jsonError(status, msg, "ai_internal_error");
        } finally {
          if (!streaming) await hold.release?.();
        }
      },
    },
  },
});
