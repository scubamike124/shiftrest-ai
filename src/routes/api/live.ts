import { createFileRoute } from "@tanstack/react-router";

/**
 * The live voice in the Companion.
 * POST: one call (src/lib/live). Body: { sdp, call, messages, localTime, timezone }.
 * PUT: the page says that its call is over, however it ended: the call is closed here, whatever has become of
 * the server that ran it. Of a test its numbers are kept (times, lengths, codes; never a word that was said).
 */
export const Route = createFileRoute("/api/live")({
  server: {
    handlers: {
      POST: async ({ request }) => {
        const { requireUser } = await import("@/lib/api/auth.server");
        const authed = await requireUser(request);
        if ("response" in authed) return authed.response;
        const { mayUseLiveVoice, LIVE_ENGINE } = await import("@/lib/live/live-access.server");
        const { allowed, test } = await mayUseLiveVoice(request);
        if (!allowed)
          return Response.json(
            { error: "Voice is not available right now.", code: "live_voice_off" },
            { status: 404 },
          );
        const { startLiveCall } = await import("@/lib/live/start-call.server");
        // Testers may name the engine; both are being compared.
        const asked = test ? request.headers.get("x-live-engine") : null;
        const engine = asked === "direct" || asked === "gateway" ? asked : LIVE_ENGINE;
        const { keepAlive } = await import("@/lib/api/keep-alive.server");
        const started = startLiveCall(request, authed.userId, { engine, test });
        // A page that goes away while the call is being connected must not leave it half begun.
        keepAlive(request, started);
        return started;
      },
      PUT: async ({ request }) => {
        const { requireUser } = await import("@/lib/api/auth.server");
        const authed = await requireUser(request);
        if ("response" in authed) return authed.response;
        const { enforceRateLimit, RATE_LIMITS } = await import("@/lib/api/ratelimit.server");
        const limited = await enforceRateLimit(authed.userId, RATE_LIMITS.realtimeReport);
        if (limited) return limited;
        const { mayUseLiveVoice } = await import("@/lib/live/live-access.server");
        const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
        const { endReportedCall } = await import("@/lib/live/voice-minutes.server");
        const report = (await request
          .clone()
          .json()
          .catch(() => ({}))) as Record<string, unknown>;
        // An end that cannot be saved is made up for by the next call.
        const saved = await endReportedCall(
          supabaseAdmin as never,
          authed.userId,
          report ?? {},
        ).then(
          () => true,
          () => (console.error("[live] the reported end was not saved"), false),
        );
        if ((await mayUseLiveVoice(request)).test) {
          const { saveCheckResult } = await import("@/lib/live/voice-check.server");
          return saveCheckResult(request, authed.userId, supabaseAdmin as never);
        }
        return Response.json({ ok: saved }, { status: saved ? 200 : 503 });
      },
    },
  },
});
