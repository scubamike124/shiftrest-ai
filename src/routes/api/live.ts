import { createFileRoute } from "@tanstack/react-router";

/**
 * The live voice in the Companion.
 * POST: one call (src/lib/live). Body: { sdp, call, messages, localTime, timezone }.
 * GET: the page has been opened, or is back on the screen: the server gets ready, so that the first tap does
 * not wait for it. Nothing is booked, and the voice service is not asked.
 * PUT: the page says that its call is over, however it ended: the call is closed here, whatever has become of
 * the server that ran it. Of a test its numbers are kept (times, lengths, codes; never a word that was said).
 */
export const Route = createFileRoute("/api/live")({
  server: {
    handlers: {
      GET: async ({ request }) => {
        const [{ requireUser }, { warmUp }] = await Promise.all([
          import("@/lib/api/auth.server"),
          import("@/lib/live/start-call.server"),
        ]);
        const authed = await requireUser(request);
        if ("response" in authed) return authed.response;
        await warmUp();
        return Response.json({ ok: true }, { headers: { "Cache-Control": "no-store" } });
      },
      POST: async ({ request }) => {
        const { claimedUser, verifyUser, LIVE_ENGINE } =
          await import("@/lib/live/live-access.server");
        const claimed = claimedUser(request);
        if (!claimed) return Response.json({ error: "Unauthorized" }, { status: 401 });
        const { userId, ahead } = claimed;
        const { startLiveCall } = await import("@/lib/live/start-call.server");
        const { keepAlive } = await import("@/lib/api/keep-alive.server");
        const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
        // Checked while the call is being prepared; nothing is written or sent before it is known.
        const entered = verifyUser(request, userId, supabaseAdmin as never);
        const started = startLiveCall(request, userId, { engine: LIVE_ENGINE, entered, ahead });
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
        const { keepAlive } = await import("@/lib/api/keep-alive.server");
        const report = (await request
          .clone()
          .json()
          .catch(() => ({}))) as Record<string, unknown>;
        // An end that cannot be saved is made up for by the next call.
        const saved = await endReportedCall(
          supabaseAdmin as never,
          authed.userId,
          report ?? {},
          (work) => keepAlive(request, work),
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
