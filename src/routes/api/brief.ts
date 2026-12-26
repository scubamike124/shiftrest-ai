/**
 * POST /api/brief — rewrite a structured plan into a conversational voice script.
 *
 * Always returns 200 to the client. Real failures are logged server-side and
 * surfaced to the UI as a structured fallback envelope so VoicePlayer can show
 * a friendly toast instead of a runtime crash screen.
 */
import { createFileRoute } from "@tanstack/react-router";
import { createClient } from "@supabase/supabase-js";
import { AIError, DEFAULT_CHAT_MODEL, chatJSON } from "@/lib/ai/gateway.server";
import {
  type BudgetHold,
  estimateTextTokens,
  logAIRequest,
  requireAIBudget,
} from "@/lib/ai/log.server";
import { BRIEF_SYSTEM, languageDirective } from "@/lib/ai/prompts.server";
import { buildTimeDirective } from "@/lib/ai/time-directive";
import { notifyOwnerAsync } from "@/lib/ops/alert.server";

type Fallback = {
  fallback: true;
  reason: "credits" | "rate_limit" | "unavailable" | "config";
  message: string;
};

function fallback(reason: Fallback["reason"], message: string): Response {
  return Response.json({ fallback: true, reason, message } satisfies Fallback);
}

function reasonFromStatus(status: number): Fallback["reason"] {
  if (status === 402) return "credits";
  if (status === 429) return "rate_limit";
  return "unavailable";
}

function messageFromReason(reason: Fallback["reason"]): string {
  switch (reason) {
    case "credits":
      return "Voice briefing is paused for now. Try again later.";
    case "rate_limit":
      return "Voice briefing is busy right now. Give it a moment and try again.";
    case "config":
      return "Voice briefing isn't configured on the server yet.";
    default:
      return "Voice briefing is temporarily unavailable. Please try again shortly.";
  }
}

function getAdmin() {
  const url = process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) return null;
  return createClient(url, key, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
}

export const Route = createFileRoute("/api/brief")({
  server: {
    handlers: {
      POST: async ({ request }) => {
        const started = Date.now();

        // Require authenticated user — briefing hits the AI gateway.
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

        let plan: string | undefined;
        let localTime: string | undefined;
        let timezone: string | undefined;
        try {
          const body = (await request.json()) as {
            plan?: string;
            localTime?: string;
            timezone?: string;
          };
          plan = typeof body?.plan === "string" ? body.plan.trim() : undefined;
          localTime = typeof body?.localTime === "string" ? body.localTime : undefined;
          timezone = typeof body?.timezone === "string" ? body.timezone : undefined;
        } catch {
          return new Response(JSON.stringify({ error: "Invalid JSON body" }), {
            status: 400,
            headers: { "Content-Type": "application/json" },
          });
        }
        if (!plan) {
          return new Response(JSON.stringify({ error: "plan required" }), {
            status: 400,
            headers: { "Content-Type": "application/json" },
          });
        }

        if (!process.env.LOVABLE_API_KEY) {
          console.error("[brief] LOVABLE_API_KEY missing");
          notifyOwnerAsync({
            severity: "critical",
            service: "brief",
            message: "config_missing: LOVABLE_API_KEY not set",
          });
          return fallback("config", messageFromReason("config"));
        }

        // Pin the greeting and clock to the user's actual local time so we
        // never greet "Good evening" at 9 AM. Shared helper used by every
        // conversational surface.
        const timeDirective = buildTimeDirective({ localTime, timezone }).directive;

        const hold: BudgetHold = { units: 1800 };
        try {
          const userId = auth.userId;
          const overBudget = await requireAIBudget(userId, undefined, hold);
          if (overBudget) return overBudget;

          // Load language pref up front so the briefing is generated directly in
          // the user's chosen language (no English-first then translate).
          const admin = getAdmin();
          if (!admin) return fallback("config", messageFromReason("config"));
          let language = "en-US";
          let accent: string | null = null;
          {
            const { data } = await admin
              .from("user_prefs")
              .select("voice_language, voice_accent")
              .eq("user_id", userId)
              .maybeSingle();
            const row = data as {
              voice_language?: string | null;
              voice_accent?: string | null;
            } | null;
            language = row?.voice_language || "en-US";
            accent = row?.voice_accent || null;
          }
          const system = languageDirective(language, accent) + BRIEF_SYSTEM + timeDirective;

          console.log(`[brief] provider_start user=${userId ?? "-"} lang=${language}`);
          const providerT0 = Date.now();
          const result = await chatJSON({
            userId: userId ?? undefined,
            messages: [
              { role: "system", content: system },
              { role: "user", content: plan },
            ],
          });
          console.log(
            `[brief] provider_done ms=${Date.now() - providerT0} prompt_tokens=${result.promptTokens ?? "-"} completion_tokens=${result.completionTokens ?? "-"} chars=${result.text?.length ?? 0}`,
          );

          if (
            !result.text?.trim() ||
            !/\p{L}/u.test(result.text) ||
            /^(?:null|undefined)$/i.test(result.text.trim())
          ) {
            console.error("[brief] empty model response");
            notifyOwnerAsync({
              severity: "error",
              service: "brief",
              message: "empty_response",
            });
            return fallback("unavailable", messageFromReason("unavailable"));
          }

          await logAIRequest(
            admin,
            {
              user_id: userId,
              intent: "brief",
              model: DEFAULT_CHAT_MODEL,
              prompt_tokens: result.promptTokens || estimateTextTokens(system.length + plan.length),
              completion_tokens: result.completionTokens || estimateTextTokens(result.text.length),
              latency_ms: Date.now() - started,
              status: "ok",
            },
            hold,
          );

          return Response.json({ script: result.text });
        } catch (e) {
          const status = e instanceof AIError ? e.status : 500;
          const message = e instanceof Error ? e.message : String(e);
          console.error("[brief] upstream failed", { status, message });
          const reason = reasonFromStatus(status);
          // Alert on genuine infra failures only.
          if (reason === "credits") {
            notifyOwnerAsync({
              severity: "critical",
              service: "brief",
              message: "credits_exhausted",
            });
          } else if (reason === "rate_limit") {
            notifyOwnerAsync({
              severity: "warning",
              service: "brief",
              message: "rate_limited",
            });
          } else if (status >= 500 || status === 401 || status === 403) {
            notifyOwnerAsync({
              severity: status === 401 || status === 403 ? "critical" : "error",
              service: "brief",
              message: status === 401 || status === 403 ? "upstream_auth_failed" : "upstream_error",
              meta: { status, error: message },
            });
          }
          return fallback(reason, messageFromReason(reason));
        } finally {
          await hold.release?.();
        }
      },
    },
  },
});
