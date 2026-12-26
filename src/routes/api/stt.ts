/**
 * POST /api/stt — Forward audio to Lovable AI Gateway transcription.
 * Multipart in (file, optional language), JSON out ({ text }).
 */
import { createFileRoute } from "@tanstack/react-router";
import type { BudgetHold } from "@/lib/ai/log.server";
import { keepAlive } from "@/lib/api/keep-alive.server";

export const Route = createFileRoute("/api/stt")({
  server: {
    handlers: {
      POST: async ({ request }) => {
        const started = Date.now();

        // Require authenticated user — STT calls a paid provider.
        const { requireUser } = await import("@/lib/api/auth.server");
        const authed = await requireUser(request);
        if ("response" in authed) return authed.response;

        // Explicit permission to share data with third-party AI (Guideline 5.1.2(i))
        // and the per-user rate limit are independent round trips, so they run
        // together. The answer is decided in the same order (a missing permission
        // wins over a rate limit); the budget reservation and the transcription
        // start only after BOTH have passed. A request refused for consent also
        // counts against the rate limit, which is the safe direction. The local
        // multipart parse of a small phone upload starts once consent is
        // confirmed and overlaps the rest of the rate check.
        let pending: Promise<FormData | null> | null = null;
        {
          const { requireAIConsent } = await import("@/lib/ai/consent.server");
          const { enforceRateLimit, RATE_LIMITS } = await import("@/lib/api/ratelimit.server");
          const consentCheck = requireAIConsent(authed.userId);
          const limitCheck = enforceRateLimit(authed.userId, RATE_LIMITS.stt).catch(() => null);
          const refused = await consentCheck;
          if (refused) return refused;
          const bytes = Number(request.headers.get("content-length"));
          pending = bytes > 0 && bytes <= 1024 * 1024 ? request.formData().catch(() => null) : null;
          const limited = await limitCheck;
          if (limited) return limited;
        }

        const apiKey = process.env.LOVABLE_API_KEY;
        if (!apiKey) {
          return Response.json({ error: "STT not configured" }, { status: 500 });
        }

        let inbound: FormData;
        try {
          const form = await (pending ?? request.formData());
          if (!form) return Response.json({ error: "multipart required" }, { status: 400 });
          inbound = form;
        } catch {
          return Response.json({ error: "multipart required" }, { status: 400 });
        }
        const file = inbound.get("file");
        if (!(file instanceof Blob) || file.size === 0) {
          return Response.json({ error: "empty audio" }, { status: 400 });
        }
        if (file.size > 24 * 1024 * 1024) {
          return Response.json({ error: "audio too large" }, { status: 413 });
        }
        const language = inbound.get("language");

        const formFor = (model: string) => {
          const form = new FormData();
          form.append("model", model);
          form.append("file", file, "recording.wav");
          if (typeof language === "string" && language) form.append("language", language);
          return form;
        };

        const { requireAIBudget, recordAIUsage, estimateSttTokens } =
          await import("@/lib/ai/log.server");
        const hold: BudgetHold = { units: estimateSttTokens(file.size) };
        try {
          const overBudget = await requireAIBudget(authed.userId, undefined, hold);
          if (overBudget) return overBudget;

          const prepared = Date.now();
          let upstream: Response;
          let model: string;
          try {
            const { gone, refused, withSpeechModel } =
              await import("@/lib/ai/speech-models.server");
            const {
              askOpenAI,
              audioBytesPerSecond,
              DIRECT_STT_MODEL,
              DIRECT_USD,
              gatewayOrDirect,
            } = await import("@/lib/ai/direct.server");
            let asked = "";
            let next = false;
            const direct = new FormData();
            direct.append("model", DIRECT_STT_MODEL);
            direct.append("file", file, "recording.wav");
            if (typeof language === "string" && language) direct.append("languages[]", language);
            // The check page asks for the model that takes over, and for nothing in its place.
            const onlyNext = inbound.get("next") === "1";
            const askGateway = async (signal?: AbortSignal) => {
              const r = await withSpeechModel("listen", onlyNext, async (m, isNext) => ({
                next: isNext,
                res: await fetch("https://ai.gateway.lovable.dev/v1/audio/transcriptions", {
                  method: "POST",
                  headers: { Authorization: `Bearer ${apiKey}` },
                  body: formFor(m),
                  signal,
                }),
              }));
              asked = r.model;
              next = r.next;
              return r.res;
            };
            // OpenAI directly when the gateway is down (direct.server.ts).
            const answer = onlyNext
              ? { res: await askGateway(), direct: false }
              : await gatewayOrDirect(askGateway, {
                  userId: authed.userId,
                  service: "stt",
                  model: DIRECT_STT_MODEL,
                  usd: DIRECT_USD.transcription(file.size, await audioBytesPerSecond(file)),
                  direct: askOpenAI("/audio/transcriptions", direct),
                  alsoDown: (status) => gone(status) || (next && refused(status)),
                  gatewayMs: 12_000,
                });
            upstream = answer.res;
            model = answer.direct ? `openai/${DIRECT_STT_MODEL}` : asked;
          } catch (e) {
            // The provider could not be reached: a retryable 503 with a provider
            // code instead of an unhandled error. Nothing is debited.
            console.error("[stt] network error", e instanceof Error ? e.message : String(e));
            const { notifyOwnerAsync } = await import("@/lib/ops/alert.server");
            notifyOwnerAsync({
              severity: "error",
              service: "stt",
              message: "network_error",
              meta: { error: e instanceof Error ? e.message : String(e) },
            });
            const { providerFailure } = await import("@/lib/ai/refusal");
            const failure = providerFailure(null);
            return Response.json(
              {
                error: "Voice is temporarily unavailable. Try again.",
                code: failure.code,
                retryable: true,
              },
              { status: failure.status },
            );
          }

          if (!upstream.ok) {
            const detail = await upstream.text().catch(() => "");
            console.error("[stt] upstream", upstream.status, detail);
            const { notifyOwnerAsync } = await import("@/lib/ops/alert.server");
            notifyOwnerAsync({
              severity: upstream.status === 402 ? "critical" : "error",
              service: "stt",
              message:
                upstream.status === 402
                  ? "STT upstream 402 — AI credits exhausted"
                  : `STT upstream ${upstream.status}`,
              meta: { status: upstream.status, detail: detail.slice(0, 500) },
            });
            const msg =
              upstream.status === 402
                ? "Voice is temporarily unavailable. Try again later."
                : upstream.status === 429
                  ? "Voice is busy. Try again."
                  : "Couldn't transcribe that — try again.";
            // Never pass the provider's status through (its 402/429 is not this
            // user's limit): 503 retryable, or 502 for audio the provider rejected.
            const { providerFailure } = await import("@/lib/ai/refusal");
            const failure = providerFailure(upstream.status);
            return Response.json(
              { error: msg, code: failure.code, retryable: failure.retryable },
              { status: failure.status },
            );
          }

          let payload: {
            text?: string;
            usage?: { input_tokens?: number; output_tokens?: number };
          } = {};
          try {
            payload = await upstream.json();
          } catch {
            /* leave empty */
          }
          const text = typeof payload?.text === "string" ? payload.text.trim() : "";

          const decoded = Date.now();
          // Accrue against the daily cap: provider tokens when reported, never
          // less than the audio-size estimate.
          let usageDispatched = decoded;
          if (text) {
            const inTok = payload.usage?.input_tokens ?? 0;
            const outTok = payload.usage?.output_tokens ?? 0;
            // Not awaited: the transcript is ready, and the insert was one database
            // round trip before the page could send it to the AI. Nothing goes
            // unmetered: the insert starts before the response is returned
            // (recordAIUsage hands the budget hold to it synchronously, so the
            // finally below does not release it), the hold keeps counting against
            // the allowance until the row consumes it, and waitUntil keeps the
            // worker alive until the row is written.
            keepAlive(
              request,
              recordAIUsage(
                authed.userId,
                {
                  intent: "stt",
                  model,
                  promptTokens: Math.max(inTok, hold.units - outTok),
                  completionTokens: outTok,
                  startedAt: started,
                },
                undefined,
                hold,
              ),
            );
            usageDispatched = Date.now();
          }

          return Response.json(
            { text },
            {
              headers: {
                "Cache-Control": "no-store",
                "Server-Timing": `prepare;dur=${prepared - started}, upstream;dur=${decoded - prepared}, usage;dur=${usageDispatched - decoded}`,
              },
            },
          );
        } finally {
          await hold.release?.();
        }
      },
    },
  },
});
