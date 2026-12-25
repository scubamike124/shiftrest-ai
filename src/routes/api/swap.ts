import type { BudgetHold } from "@/lib/ai/log.server";
import { createFileRoute } from "@tanstack/react-router";

const SYSTEM = `You are RestPilot AI's recovery analyst. Evaluate whether a shift worker should accept a proposed extra shift, weighing it against their current week and recovery state.

Return ONLY valid JSON in this exact shape:
{
  "verdict": "take_it" | "take_with_caveats" | "skip_it",
  "verdict_label": "Take it" | "Take it — with caveats" | "Skip it",
  "cost": "low" | "medium" | "high",
  "cost_reason": "One sentence (max 20 words) on why.",
  "risks": ["Risk 1 (max 12 words)", "Risk 2", "Risk 3"],
  "naps": [
    {"time": "HH:MM", "duration_min": 20, "why": "Why this nap (max 14 words)"}
  ],
  "summary": "Two sentences of warm coach guidance, second person."
}

Rules:
- Always spell units fully in summary ("milligrams", "minutes", "hours").
- Use 24h times in nap "time".
- 0–3 risks. 0–2 naps. Always at least one entry in risks.
- Be specific to the proposed shift and current week — never generic.`;

export const Route = createFileRoute("/api/swap")({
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
            console.error("swap error", upstream.status, t);
            if (upstream.status !== 429 && upstream.status !== 402) {
              const { notifyOwnerAsync } = await import("@/lib/ops/alert.server");
              notifyOwnerAsync({
                severity: "high",
                service: "swap",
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
          const cleaned = raw.replace(/^```(?:json)?\s*/i, "").replace(/```\s*$/i, "");
          let parsed: unknown;
          try {
            parsed = JSON.parse(cleaned);
            const swap = parsed as Record<string, unknown>;
            if (
              typeof swap.verdict !== "string" ||
              !["take_it", "take_with_caveats", "skip_it"].includes(swap.verdict) ||
              typeof swap.cost !== "string" ||
              !["low", "medium", "high"].includes(swap.cost) ||
              typeof swap.summary !== "string" ||
              !swap.summary.trim() ||
              !Array.isArray(swap.risks) ||
              !swap.risks.every((risk) => typeof risk === "string") ||
              !Array.isArray(swap.naps) ||
              !swap.naps.every(
                (nap) =>
                  typeof nap?.time === "string" &&
                  Number.isFinite(nap.duration_min) &&
                  typeof nap.why === "string",
              ) ||
              (swap.verdict_label != null && typeof swap.verdict_label !== "string") ||
              (swap.cost_reason != null && typeof swap.cost_reason !== "string")
            )
              throw new Error("Invalid swap response");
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
                intent: "swap",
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
          console.error("swap route error:", e);
          const { notifyOwnerAsync } = await import("@/lib/ops/alert.server");
          notifyOwnerAsync({
            severity: "high",
            service: "swap",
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
