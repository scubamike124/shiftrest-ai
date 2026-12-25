// ElevenLabs TTS route — mirrors /api/tts contract (text + voice + mode → MP3)
// so speak.ts can swap providers behind a flag without UI changes.

import type { BudgetHold } from "@/lib/ai/log.server";
import { openAudioStream } from "@/lib/ai/tts-stream.server";
import { createFileRoute } from "@tanstack/react-router";
import { resolveElevenVoice } from "@/lib/companion/eleven-voices";

type Fallback = {
  fallback: true;
  reason: "credits" | "rate_limit" | "unavailable" | "config";
  message: string;
};

function fallback(reason: Fallback["reason"], message: string): Response {
  // Return non-2xx so the client's `!resp.ok` fallback branch kicks in and
  // routes to OpenAI instead of treating this JSON envelope as audio bytes.
  // Never 402/429: those statuses belong to the user's own allowance and rate
  // limit (src/lib/ai/refusal.ts). A provider problem is a 503 (or 502).
  const status = reason === "credits" || reason === "rate_limit" ? 503 : 502;
  const code = reason === "rate_limit" ? "ai_provider_busy" : "ai_provider_unavailable";
  return Response.json(
    { fallback: true, reason, message, code } satisfies Fallback & { code: string },
    { status, headers: { "x-tts-provider": "elevenlabs", "x-tts-reason": reason } },
  );
}

function messageFromReason(reason: Fallback["reason"]): string {
  switch (reason) {
    case "credits":
      return "Voice playback is paused for now. Try again later.";
    case "rate_limit":
      return "ElevenLabs is rate-limiting. Try again in a moment.";
    case "config":
      return "ElevenLabs isn't configured on the server yet.";
    default:
      return "ElevenLabs voice is temporarily unavailable.";
  }
}

export const Route = createFileRoute("/api/tts-elevenlabs")({
  server: {
    handlers: {
      POST: async ({ request }) => {
        const t0 = Date.now();

        // Require authenticated user — ElevenLabs is a paid provider call.
        const { requireUser } = await import("@/lib/api/auth.server");
        const auth = await requireUser(request);
        if ("response" in auth) return auth.response;

        // Explicit permission to share data with third-party AI (Guideline 5.1.2(i)).
        {
          const { requireAIConsent } = await import("@/lib/ai/consent.server");
          const refused = await requireAIConsent(auth.userId);
          if (refused) return refused;
        }

        {
          const { enforceRateLimit, RATE_LIMITS } = await import("@/lib/api/ratelimit.server");
          const limited = await enforceRateLimit(auth.userId, RATE_LIMITS.tts);
          if (limited) return limited;
        }

        let hold: BudgetHold | undefined;
        try {
          const reqBody = (await request.json()) as {
            text?: string;
            voice?: string;
            mode?: "normal" | "sleep" | "encouraging" | "thinking";
          };
          const text = reqBody.text;
          if (typeof text !== "string" || !text.trim()) {
            console.warn("[tts-elevenlabs] bad_request reason=missing_text");
            return new Response(JSON.stringify({ error: "text required" }), {
              status: 400,
              headers: { "Content-Type": "application/json" },
            });
          }
          const apiKey = process.env.ELEVENLABS_API_KEY;
          if (!apiKey) {
            console.error(
              "[tts-elevenlabs] provider_failure reason=config_missing ELEVENLABS_API_KEY not set",
            );
            const { notifyOwnerAsync } = await import("@/lib/ops/alert.server");
            notifyOwnerAsync({
              severity: "critical",
              service: "tts-elevenlabs",
              message: "ELEVENLABS_API_KEY missing on server",
            });
            return fallback("config", messageFromReason("config"));
          }

          // Only the voices RestPilot offers; anything else gets the default.
          const voiceId = resolveElevenVoice(reqBody.voice);
          const mode = reqBody.mode ?? "normal";

          // Per-mode prosody presets (Final polish — bedtime tuning).
          // - normal: slower (0.88), softer (style 0.05), more stable (0.72),
          //   speaker_boost OFF so loudness stays flat turn-to-turn.
          // - sleep: drops [soft] (caused volume dropouts vs normal); keeps [slowly].
          // - encouraging: keeps speaker_boost for clarity in louder moments.
          // - thinking: same flat profile as normal.
          const preset =
            mode === "sleep"
              ? {
                  stability: 0.78,
                  similarity: 0.82,
                  style: 0.05,
                  speed: 0.86,
                  prefix: "[slowly] ",
                  boost: false,
                }
              : mode === "encouraging"
                ? {
                    stability: 0.5,
                    similarity: 0.8,
                    style: 0.4,
                    speed: 1.0,
                    prefix: "[warm] ",
                    boost: true,
                  }
                : mode === "thinking"
                  ? {
                      stability: 0.7,
                      similarity: 0.8,
                      style: 0.08,
                      speed: 0.92,
                      prefix: "",
                      boost: false,
                    }
                  : {
                      stability: 0.72,
                      similarity: 0.8,
                      style: 0.05,
                      speed: 0.88,
                      prefix: "",
                      boost: false,
                    };

          const input = (preset.prefix + text).slice(0, 4000);
          const textLen = input.length;
          const { requireAIBudget, recordAIUsage, estimateElevenLabsTokens } =
            await import("@/lib/ai/log.server");
          hold = { units: estimateElevenLabsTokens(input.length) };
          const overBudget = await requireAIBudget(auth.userId, undefined, hold, request.headers);
          if (overBudget) return overBudget;

          console.log(
            `[tts-elevenlabs] provider_start voice=${voiceId} mode=${mode} textLen=${textLen}`,
          );
          const providerT0 = Date.now();
          // A client that goes away (barge-in, navigation) must stop paid generation,
          // and a provider that never answers must not hang the route: abort upstream on
          // either. The timeout ends once the first audio bytes arrive.
          const upstreamCtrl = new AbortController();
          const onClientAbort = () => upstreamCtrl.abort();
          if (request.signal?.aborted) upstreamCtrl.abort();
          request.signal?.addEventListener("abort", onClientAbort, { once: true });
          const headerTimer = setTimeout(() => upstreamCtrl.abort(), 12_000);
          let upstream: Response;
          let audio: ReadableStream<Uint8Array> | null = null;
          try {
            upstream = await fetch(
              `https://api.elevenlabs.io/v1/text-to-speech/${voiceId}/stream?output_format=mp3_44100_128`,
              {
                method: "POST",
                signal: upstreamCtrl.signal,
                headers: {
                  "xi-api-key": apiKey,
                  "Content-Type": "application/json",
                },
                body: JSON.stringify({
                  text: input,
                  model_id: "eleven_turbo_v2_5",
                  voice_settings: {
                    stability: preset.stability,
                    similarity_boost: preset.similarity,
                    style: preset.style,
                    use_speaker_boost: preset.boost,
                    speed: preset.speed,
                  },
                }),
              },
            );
            if (upstream.ok) audio = await openAudioStream(upstream);
          } finally {
            clearTimeout(headerTimer);
          }
          console.log(
            `[tts-elevenlabs] provider_headers ms=${Date.now() - providerT0} status=${upstream.status}`,
          );

          if (!upstream.ok) {
            const upstreamBody = await upstream.text().catch(() => "");
            const reason: Fallback["reason"] =
              upstream.status === 402
                ? "credits"
                : upstream.status === 429
                  ? "rate_limit"
                  : "unavailable";
            console.error(
              `[tts-elevenlabs] provider_failure reason=${reason} status=${upstream.status} voice=${voiceId} mode=${mode} textLen=${textLen} ms=${Date.now() - t0} body=${upstreamBody.slice(0, 240)}`,
            );
            // Alert owner on structural provider issues (credits, outage).
            // Skip rate_limit — user retries handle that transparently.
            if (reason !== "rate_limit") {
              const { notifyOwnerAsync } = await import("@/lib/ops/alert.server");
              notifyOwnerAsync({
                severity: reason === "credits" ? "critical" : "high",
                service: "tts-elevenlabs",
                message: `ElevenLabs upstream ${reason} (HTTP ${upstream.status})`,
                meta: {
                  status: upstream.status,
                  voiceId,
                  mode,
                  snippet: upstreamBody.slice(0, 240),
                },
              });
            }
            return fallback(reason, messageFromReason(reason));
          }

          if (!audio) return fallback("unavailable", messageFromReason("unavailable"));
          console.log(
            `[tts-elevenlabs] provider_ok voice=${voiceId} mode=${mode} textLen=${textLen} ms=${Date.now() - t0}`,
          );
          {
            await recordAIUsage(
              auth.userId,
              {
                intent: "tts-elevenlabs",
                model: "elevenlabs/tts",
                promptTokens: hold.units,
              },
              undefined,
              hold,
            );
          }
          return new Response(audio, {
            headers: { "Content-Type": "audio/mpeg", "Cache-Control": "no-store" },
          });
        } catch (e) {
          console.error(
            `[tts-elevenlabs] provider_failure reason=network ms=${Date.now() - t0} err=${e instanceof Error ? e.message : String(e)}`,
          );
          // A listener that went away (barge-in / navigation) is not an outage: no alert.
          if (!request.signal?.aborted) {
            const { notifyOwnerAsync } = await import("@/lib/ops/alert.server");
            notifyOwnerAsync({
              severity: "high",
              service: "tts-elevenlabs",
              message: `ElevenLabs network error: ${e instanceof Error ? e.message : String(e)}`,
            });
          }
          return fallback("unavailable", messageFromReason("unavailable"));
        } finally {
          await hold?.release?.();
        }
      },
    },
  },
});
