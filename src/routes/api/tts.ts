import type { BudgetHold } from "@/lib/ai/log.server";
import { openAudioStream } from "@/lib/ai/tts-stream.server";
import { callTtsUpstream, pcmGate } from "@/lib/ai/tts-upstream.server";
import {
  TTS_FORMAT_HEADER,
  classifyUpstreamAudio,
  formatHeaderValue,
  type TtsFormat,
} from "@/lib/voice/tts-format";
import { createFileRoute } from "@tanstack/react-router";
import { createClient } from "@supabase/supabase-js";
import {
  DEFAULT_VOICE_PROFILE,
  buildInstructions,
  clampSpeed,
  MODE_SPEED,
  VOICE_OPTIONS,
  type PersonalityKey,
  type SpeakMode,
  type VoiceProfile,
} from "@/lib/voice/profile";
import { notifyOwnerAsync } from "@/lib/ops/alert.server";
import { keepAlive } from "@/lib/api/keep-alive.server";

type Fallback = {
  fallback: true;
  reason: "credits" | "rate_limit" | "unavailable" | "config";
  message: string;
};

// Honest status codes: this used to return HTTP 200 + JSON for every provider
// failure, so the Companion's player fed the JSON error body to <audio>, cached it
// as if it were audio and reported a generic "Voice unavailable". A non-2xx status
// plus `x-tts-reason` lets the client tell credits / busy / config / provider-down
// apart and fall back to the on-device voice.
//
// Never 402/429: those statuses belong to the user's own allowance and rate limit
// (src/lib/ai/refusal.ts), and the browser reads the `code`, not the status. A
// provider problem is a 503 (credits, busy) or a 502 (config, unavailable), the same
// contract as /api/tts-elevenlabs.
function fallback(reason: Fallback["reason"], message: string): Response {
  const status = reason === "credits" || reason === "rate_limit" ? 503 : 502;
  const code = reason === "rate_limit" ? "ai_provider_busy" : "ai_provider_unavailable";
  return Response.json(
    { fallback: true, reason, message, code } satisfies Fallback & { code: string },
    {
      status,
      headers: { "x-tts-provider": "openai", "x-tts-reason": reason, "Cache-Control": "no-store" },
    },
  );
}

/** Max wait for the provider's initial audio (the audio body then streams through). */
const UPSTREAM_START_TIMEOUT_MS = 12_000;

function messageFromReason(reason: Fallback["reason"]): string {
  switch (reason) {
    case "credits":
      return "Voice playback is paused for now. Try again later.";
    case "rate_limit":
      return "Voice playback is busy. Try again in a moment.";
    case "config":
      return "Voice playback isn't configured on the server yet.";
    default:
      return "Voice playback is temporarily unavailable.";
  }
}

const VALID_VOICE_IDS = new Set(VOICE_OPTIONS.map((v) => v.id));
const VALID_PERSONALITIES = new Set<PersonalityKey>([
  "calm",
  "friendly",
  "professional",
  "motivational",
  "companion",
  "coach",
  "energetic",
]);

/**
 * The signed-in user's voice settings. Takes the id requireUser() already
 * verified (a second auth.getUser() here was a duplicate network round trip on
 * the way to the first sound). Never throws: any failure means the defaults.
 */
async function loadUserVoiceProfile(userId: string): Promise<VoiceProfile> {
  const url = process.env.SUPABASE_URL;
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !serviceKey) return DEFAULT_VOICE_PROFILE;
  try {
    const supa = createClient(url, serviceKey, {
      auth: { persistSession: false, autoRefreshToken: false },
    });
    const { data } = await supa
      .from("user_prefs")
      .select(
        "voice_id, voice_language, voice_accent, voice_personality, voice_speed, voice_instructions",
      )
      .eq("user_id", userId)
      .maybeSingle();
    if (!data) return DEFAULT_VOICE_PROFILE;
    const row = data as {
      voice_id: string | null;
      voice_language: string | null;
      voice_accent: string | null;
      voice_personality: string | null;
      voice_speed: number | string | null;
      voice_instructions: string | null;
    };
    return {
      voiceId: VALID_VOICE_IDS.has(row.voice_id ?? "")
        ? (row.voice_id as string)
        : DEFAULT_VOICE_PROFILE.voiceId,
      language: row.voice_language || DEFAULT_VOICE_PROFILE.language,
      accent: row.voice_accent || null,
      personality: VALID_PERSONALITIES.has(row.voice_personality as PersonalityKey)
        ? (row.voice_personality as PersonalityKey)
        : DEFAULT_VOICE_PROFILE.personality,
      speed: clampSpeed(row.voice_speed),
      instructionsOverride: row.voice_instructions || null,
    };
  } catch (e) {
    console.warn("[tts] profile load failed", e);
    return DEFAULT_VOICE_PROFILE;
  }
}

export const Route = createFileRoute("/api/tts")({
  server: {
    handlers: {
      POST: async ({ request }) => {
        const startedAt = Date.now();
        // Require an authenticated user — TTS is a paid provider call.
        const { requireUser } = await import("@/lib/api/auth.server");
        const auth = await requireUser(request);
        if ("response" in auth) return auth.response;

        // Explicit permission to share data with third-party AI (Guideline 5.1.2(i))
        // and the per-user rate limit are independent round trips, so they run
        // together. The answer is decided in the same order (a missing permission
        // wins over a rate limit); the budget reservation and the provider call
        // start only after BOTH have passed. A request refused for consent also
        // counts against the rate limit, which is the safe direction.
        const { requireAIConsent } = await import("@/lib/ai/consent.server");
        const { enforceRateLimit, RATE_LIMITS } = await import("@/lib/api/ratelimit.server");
        const consentCheck = requireAIConsent(auth.userId);
        const limitCheck = enforceRateLimit(auth.userId, RATE_LIMITS.tts).catch(() => null);
        {
          const refused = await consentCheck;
          if (refused) return refused;
        }

        // Consent is confirmed: the user's own voice settings are now read while
        // the rate-limit and budget checks run (one round trip off the way to the
        // first sound). A request refused for consent never reads them. The result
        // is only used after every check has passed; nothing is sent to a provider here.
        const profilePromise = loadUserVoiceProfile(auth.userId);
        void profilePromise.catch(() => undefined);

        {
          const limited = await limitCheck;
          if (limited) return limited;
        }

        let hold: BudgetHold | undefined;
        try {
          const body = (await request.json()) as {
            text?: string;
            // Optional overrides (used by the in-settings preview):
            voice?: string;
            language?: string;
            accent?: string | null;
            personality?: PersonalityKey;
            speed?: number;
            instructions?: string;
            mode?: SpeakMode;
            /** "pcm": the page can play raw PCM while it streams in. Only an offer: the answer says what it is. */
            format?: string;
            /** The check page: the voice that takes over (speech-models.server.ts). */
            next?: boolean;
          };
          const text = body.text;
          if (typeof text !== "string" || !text.trim()) {
            return new Response(JSON.stringify({ error: "text required" }), {
              status: 400,
              headers: { "Content-Type": "application/json" },
            });
          }
          const apiKey = process.env.LOVABLE_API_KEY;
          if (!apiKey) {
            console.error("[tts] LOVABLE_API_KEY missing");
            notifyOwnerAsync({
              severity: "critical",
              service: "tts",
              message: "config_missing: LOVABLE_API_KEY not set",
            });
            return fallback("config", messageFromReason("config"));
          }

          const input = text.slice(0, 4000);
          const { requireAIBudget, recordAIUsage, estimateTtsTokens } =
            await import("@/lib/ai/log.server");
          hold = { units: estimateTtsTokens(input.length) };
          const overBudget = await requireAIBudget(auth.userId, undefined, hold);
          if (overBudget) return overBudget;

          const profile = await profilePromise;

          const VALID_MODES = new Set<SpeakMode>(["normal", "sleep", "encouraging", "thinking"]);
          const mode: SpeakMode = body.mode && VALID_MODES.has(body.mode) ? body.mode : "normal";

          const merged: VoiceProfile = {
            voiceId: body.voice && VALID_VOICE_IDS.has(body.voice) ? body.voice : profile.voiceId,
            language: body.language || profile.language,
            accent: body.accent !== undefined ? body.accent : profile.accent,
            personality:
              body.personality && VALID_PERSONALITIES.has(body.personality)
                ? body.personality
                : profile.personality,
            // Mode speed overrides default unless the caller explicitly sent one.
            speed: body.speed !== undefined ? clampSpeed(body.speed) : clampSpeed(MODE_SPEED[mode]),
            instructionsOverride: body.instructions ?? profile.instructionsOverride,
          };

          const instructions = buildInstructions(merged, mode);

          // Bound the wait for initial audio and clear the timer so
          // the streamed audio body is never cut mid-sentence.
          const ctrl = new AbortController();
          if (request.signal?.aborted) ctrl.abort();
          request.signal?.addEventListener("abort", () => ctrl.abort(), { once: true });
          let timer = setTimeout(() => ctrl.abort(), UPSTREAM_START_TIMEOUT_MS);
          let upstream: Response;
          let audio: ReadableStream<Uint8Array> | null = null;
          // Held in an object: it is set from the first-chunk callback below.
          const answer: { format: TtsFormat } = { format: { kind: "mp3" } };
          const upstreamStartedAt = Date.now();
          const preparedMs = upstreamStartedAt - startedAt;
          let model: string;
          try {
            const { geminiSpeechBody, gone, nextInUse, refused, wavOf, withSpeechModel } =
              await import("@/lib/ai/speech-models.server");
            const { DIRECT_USD, gatewayOrDirect } = await import("@/lib/ai/direct.server");
            const { REALTIME_MODEL } = await import("@/lib/live/realtime-control.server");
            const onlyNext = body.next === true;
            const wait = (ms: number) => {
              clearTimeout(timer);
              timer = setTimeout(() => ctrl.abort(), ms);
            };
            // Google's model may send nothing before the whole clip is ready.
            const wholeClipMs = UPSTREAM_START_TIMEOUT_MS + input.length * 15;
            const askGateway = async (signal: AbortSignal | undefined) => {
              const send = (speech: string) =>
                fetch("https://ai.gateway.lovable.dev/v1/audio/speech", {
                  method: "POST",
                  headers: {
                    Authorization: `Bearer ${apiKey}`,
                    "Content-Type": "application/json",
                  },
                  body: speech,
                  signal,
                });
              const r = await withSpeechModel("read", onlyNext, async (m, next) => {
                if (next) {
                  wait(wholeClipMs);
                  const speech = { model: m, input, voice: merged.voiceId, instructions };
                  const res = await send(geminiSpeechBody({ ...speech, speed: merged.speed }));
                  return { res, requested: "pcm" as const, next };
                }
                // PCM is an optimisation the gateway may not support: a refusal is retried as mp3
                // right here (nothing was generated or billed), and remembered for a while.
                const { upstream: res, requested } = await callTtsUpstream({
                  wantPcm: body.format === "pcm",
                  call: (format) =>
                    send(
                      JSON.stringify({
                        model: m,
                        input,
                        voice: merged.voiceId,
                        response_format: format,
                        speed: merged.speed,
                        instructions,
                      }),
                    ),
                });
                return { res, requested, next };
              });
              result = r;
              return r.res;
            };
            let result = { model: "", requested: "mp3" as "pcm" | "mp3", next: false };
            // OpenAI directly when the gateway is down, with the same voice (read-aloud.server.ts).
            const way = {
              userId: auth.userId,
              service: "tts",
              model: REALTIME_MODEL,
              usd: DIRECT_USD.speech(input.length),
              direct: async (key: string, signal: AbortSignal | undefined) => {
                wait(UPSTREAM_START_TIMEOUT_MS);
                const { readAloud } = await import("@/lib/ai/read-aloud.server");
                const speech = { input, voice: merged.voiceId, speed: merged.speed, instructions };
                return readAloud(key, speech, signal);
              },
              alsoDown: (status: number) => gone(status) || (result.next && refused(status)),
              signal: ctrl.signal,
              gatewayMs: nextInUse("read") ? wholeClipMs : 6000,
            };
            // The check page wants to know whether the new voice works, not hear another one.
            const { res, direct } = onlyNext
              ? { res: await askGateway(ctrl.signal), direct: false }
              : await gatewayOrDirect(askGateway, way);
            if (direct)
              result = { model: `openai/${REALTIME_MODEL}`, requested: "pcm", next: true };
            upstream = res;
            model = result.model;
            if (upstream.ok) {
              audio = await openAudioStream(upstream, (first) => {
                answer.format = classifyUpstreamAudio({
                  requested: result.requested,
                  contentType: upstream.headers.get("content-type"),
                  firstBytes: first,
                });
              });
              // Asked for PCM but got something else (mp3 with a PCM request, ...): do not ask again soon.
              if (result.requested === "pcm" && !result.next) {
                if (answer.format.kind === "pcm") pcmGate.notePcm();
                else pcmGate.noteNotPcm();
              }
              clearTimeout(timer); // it was for the beginning; collecting a long text takes longer
              // Raw samples for a page that has not asked for them: a file it can play.
              if (audio && answer.format.kind === "pcm" && body.format !== "pcm") {
                audio = (await wavOf(audio, answer.format.rate)).stream();
                answer.format = { kind: "wav" };
              }
            }
          } finally {
            clearTimeout(timer);
          }
          const upstreamMs = Date.now() - upstreamStartedAt;

          if (!upstream.ok) {
            const t = await upstream.text().catch(() => "");
            console.error("[tts] upstream failed", upstream.status, t);
            // 401/403/404 mean OUR side is wrong (key rejected, endpoint or model not
            // offered by the gateway): report "config" so the owner is pointed at the
            // setting instead of a vague "temporarily unavailable".
            const reason: Fallback["reason"] =
              upstream.status === 402
                ? "credits"
                : upstream.status === 429
                  ? "rate_limit"
                  : upstream.status === 401 || upstream.status === 403 || upstream.status === 404
                    ? "config"
                    : "unavailable";
            // Alert only on genuine infra failures.
            if (upstream.status === 402) {
              notifyOwnerAsync({
                severity: "critical",
                service: "tts",
                message: "credits_exhausted",
              });
            } else if (upstream.status === 429) {
              notifyOwnerAsync({
                severity: "warning",
                service: "tts",
                message: "rate_limited",
              });
            } else if (upstream.status === 401 || upstream.status === 403) {
              notifyOwnerAsync({
                severity: "critical",
                service: "tts",
                message: "upstream_auth_failed",
                meta: { status: upstream.status },
              });
            } else if (upstream.status === 404) {
              notifyOwnerAsync({
                severity: "critical",
                service: "tts",
                message: "upstream_endpoint_or_model_not_found",
                meta: { status: upstream.status },
              });
            } else if (upstream.status >= 500) {
              notifyOwnerAsync({
                severity: "error",
                service: "tts",
                message: "upstream_5xx",
                meta: { status: upstream.status },
              });
            }
            return fallback(reason, messageFromReason(reason));
          }

          // A 200 that is not audio (JSON/HTML error page, empty body) must not be
          // relayed as "audio/mpeg" — the client would cache it and fail to decode it.
          // Nothing is debited for it (the usage record below is only reached on audio).
          const upstreamType = (upstream.headers.get("content-type") || "").toLowerCase();
          if (!audio) {
            console.error("[tts] upstream 200 but not audio", upstreamType || "(no content-type)");
            notifyOwnerAsync({
              severity: "error",
              service: "tts",
              message: "upstream_not_audio",
              meta: { contentType: upstreamType },
            });
            return fallback("unavailable", messageFromReason("unavailable"));
          }

          {
            // Accrue against the daily cap (estimate: TTS reports no tokens).
            // The audio is already coming back, so the usage row is NOT awaited
            // here: that insert was one database round trip on the way to the
            // first sound of every clip. Nothing goes unmetered: the call starts
            // the insert before the response is returned (recordAIUsage hands the
            // budget hold to the insert synchronously, so the finally below does
            // not release it), the hold keeps counting against the allowance until
            // the insert consumes it, and waitUntil keeps the worker alive until
            // the row is written.
            keepAlive(
              request,
              recordAIUsage(
                auth.userId,
                {
                  intent: "tts",
                  startedAt,
                  model,
                  promptTokens: hold.units,
                },
                undefined,
                hold,
              ),
            );
          }

          return new Response(audio, {
            headers: {
              "Content-Type":
                answer.format.kind === "pcm"
                  ? "audio/pcm"
                  : answer.format.kind === "wav"
                    ? "audio/wav"
                    : "audio/mpeg",
              "Cache-Control": "no-store",
              "x-tts-provider": "openai",
              // What the body is, so the page streams PCM or takes the whole-clip path.
              [TTS_FORMAT_HEADER]: formatHeaderValue(answer.format),
              // Numbers only (see captureServerTiming): our checks, then the gateway's first audio.
              "Server-Timing": `prepare;dur=${preparedMs}, upstream;dur=${upstreamMs}`,
            },
          });
        } catch (e) {
          console.error("[tts] route error", e);
          // Network / fetch error reaching the provider — genuine infra failure.
          notifyOwnerAsync({
            severity: "error",
            service: "tts",
            message: "network_error",
            meta: { error: e instanceof Error ? e.message : String(e) },
          });
          return fallback("unavailable", messageFromReason("unavailable"));
        } finally {
          await hold?.release?.();
        }
      },
    },
  },
});
