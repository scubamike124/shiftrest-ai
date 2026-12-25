import { normalizeBrief } from "@/lib/ai-brief";
import type { BudgetHold } from "@/lib/ai/log.server";
import { createFileRoute } from "@tanstack/react-router";

// Produces a personalized, proactive briefing the dashboard renders on every open.
// Input: deterministic context string + recent signals (computed client-side).
// Output: JSON { greeting, headline, fatigue_note, top_actions[3], coach_note }.

const SYSTEM = `You are RestPilot AI, a warm and concrete recovery coach.

Given a CONTEXT block describing a shift worker's day, fatigue, recovery, and signals, return a personalized briefing. Be specific — refer to their actual shift times, fatigue level, and pattern. Never generic.

Return ONLY valid JSON matching this exact shape (no markdown, no preamble):
{
  "greeting": "Short warm greeting referencing time of day or pattern (max 10 words)",
  "headline": "One punchy sentence summarizing today's priority (max 16 words)",
  "fatigue_note": "One sentence on why fatigue is what it is today (max 22 words)",
  "top_actions": [
    {"icon": "sun|coffee|moon|water|food|nap|light", "title": "3-5 word title", "detail": "One sentence with exact time/dose."},
    {"icon": "...", "title": "...", "detail": "..."},
    {"icon": "...", "title": "...", "detail": "..."}
  ],
  "coach_note": "One closing line of encouragement or a small win to chase (max 20 words)"
}

Rules:
- Always include exact units spelled fully ("100 milligrams", "30 minutes", "65 degrees Fahrenheit").
- top_actions must be ordered by impact. Avoid duplicates.
- If no shift today, focus on recovery, anchor sleep, and prep for next shift.
- Tone: warm, confident, never preachy.`;

export const Route = createFileRoute("/api/insights")({
  server: {
    handlers: {
      POST: async ({ request }) => {
        const hold: BudgetHold = { units: 1800 };
        const startedAt = Date.now();
        try {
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
            const limited = await enforceRateLimit(auth.userId, RATE_LIMITS.ai);
            if (limited) return limited;
          }

          {
            const { requireAIBudget } = await import("@/lib/ai/log.server");
            const overBudget = await requireAIBudget(auth.userId, undefined, hold, request.headers);
            if (overBudget) return overBudget;
          }

          const { context } = (await request.json()) as { context?: string };
          if (!context || typeof context !== "string") {
            return new Response(JSON.stringify({ error: "context required" }), {
              status: 400,
              headers: { "Content-Type": "application/json" },
            });
          }
          const apiKey = process.env.LOVABLE_API_KEY;
          if (!apiKey) {
            return new Response(JSON.stringify({ error: "AI not configured" }), {
              status: 500,
              headers: { "Content-Type": "application/json" },
            });
          }

          const upstream = await fetch("https://ai.gateway.lovable.dev/v1/chat/completions", {
            method: "POST",
            headers: {
              Authorization: `Bearer ${apiKey}`,
              "Content-Type": "application/json",
            },
            body: JSON.stringify({
              model: "google/gemini-3-flash-preview",
              messages: [
                { role: "system", content: SYSTEM },
                { role: "user", content: context },
              ],
              response_format: { type: "json_object" },
            }),
          });

          if (!upstream.ok) {
            const t = await upstream.text().catch(() => "");
            console.error("insights error", upstream.status, t);
            if (upstream.status !== 429 && upstream.status !== 402) {
              const { notifyOwnerAsync } = await import("@/lib/ops/alert.server");
              notifyOwnerAsync({
                severity: "high",
                service: "insights",
                message: `AI gateway upstream ${upstream.status}`,
                meta: { snippet: t.slice(0, 240) },
              });
            }
            // Never pass the provider's status through: its 429 is not this
            // user's limit. Retryable 503 (502 for a rejected request) + code.
            const { providerFailureResponse } = await import("@/lib/ai/refusal");
            return providerFailureResponse(upstream.status);
          }

          const data = (await upstream.json()) as {
            choices?: { message?: { content?: string } }[];
            usage?: { prompt_tokens?: number; completion_tokens?: number };
          };
          const content = data?.choices?.[0]?.message?.content;
          const raw = typeof content === "string" ? content.trim() : "";
          // Strip accidental code fences just in case.
          const cleaned = raw.replace(/^```(?:json)?\s*/i, "").replace(/```\s*$/i, "");
          let parsed: unknown;
          try {
            parsed = JSON.parse(cleaned);
            const brief = normalizeBrief(parsed);
            if (
              !brief ||
              ![
                brief.headline,
                brief.fatigue_note,
                ...brief.top_actions.flatMap((a) => [a.title, a.detail]),
              ].some((text) => text.trim())
            ) {
              throw new Error("Empty brief");
            }
            parsed = brief;
          } catch {
            return new Response(JSON.stringify({ error: "Bad AI response" }), {
              status: 502,
              headers: { "Content-Type": "application/json" },
            });
          }
          {
            // Accrue against the daily cap (provider usage, else estimate).
            const { recordAIUsage, estimateTextTokens } = await import("@/lib/ai/log.server");
            await recordAIUsage(
              auth.userId,
              {
                startedAt,
                intent: "insights",
                model: "google/gemini-3-flash-preview",
                promptTokens:
                  data.usage?.prompt_tokens ?? estimateTextTokens(SYSTEM.length + context.length),
                completionTokens: data.usage?.completion_tokens ?? estimateTextTokens(raw.length),
              },
              undefined,
              hold,
            );
          }
          return Response.json(parsed);
        } catch (e) {
          console.error("insights route error:", e);
          const { notifyOwnerAsync } = await import("@/lib/ops/alert.server");
          notifyOwnerAsync({
            severity: "high",
            service: "insights",
            message: `Unhandled route error: ${e instanceof Error ? e.message : String(e)}`,
          });
          return new Response(
            JSON.stringify({ error: e instanceof Error ? e.message : "Unknown" }),
            { status: 500, headers: { "Content-Type": "application/json" } },
          );
        } finally {
          await hold.release?.();
        }
      },
    },
  },
});
