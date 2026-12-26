import { createFileRoute } from "@tanstack/react-router";

const notFound = () => Response.json({ error: "Not found" }, { status: 404 });

/** The signed-in tester, or null for everybody else (live-access.server.ts). */
async function tester(request: Request): Promise<string | null> {
  const { claimedUser, verifyTester } = await import("@/lib/live/live-access.server");
  const userId = claimedUser(request)?.userId;
  if (!userId) return null;
  const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
  return (await verifyTester(request, userId, supabaseAdmin as never)) ? userId : null;
}

/**
 * The live voice in the Companion, for testers only.
 * POST: one call (src/lib/live). Body: { sdp, call, messages, localTime, timezone }.
 * GET: the page has been opened, or is back on the screen: the server gets ready, so that the first tap does
 * not wait for it. Nothing is booked, and the voice service is not asked.
 * PUT: the page says that its call is over, however it ended: the call is closed here, whatever has become of
 * the server that ran it, and its numbers are kept (times, lengths, codes; never a word that was said).
 */
export const Route = createFileRoute("/api/live")({
  server: {
    handlers: {
      GET: async ({ request }) => {
        const [userId, { warmUp }] = await Promise.all([
          tester(request),
          import("@/lib/live/start-call.server"),
        ]);
        if (!userId) return notFound();
        await warmUp();
        return Response.json({ ok: true }, { headers: { "Cache-Control": "no-store" } });
      },
      POST: async ({ request }) => {
        const { claimedUser, verifyTester } = await import("@/lib/live/live-access.server");
        const claimed = claimedUser(request);
        if (!claimed) return notFound();
        const { userId, ahead } = claimed;
        const { LIVE_ENGINE } = await import("@/lib/live/live-access.server");
        const { startLiveCall } = await import("@/lib/live/start-call.server");
        const { keepAlive } = await import("@/lib/api/keep-alive.server");
        const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
        // Checked while the call is being prepared; nothing is written or sent before it is known.
        const entered = verifyTester(request, userId, supabaseAdmin as never);
        const started = startLiveCall(request, userId, { engine: LIVE_ENGINE, entered, ahead });
        // A page that goes away while the call is being connected must not leave it half begun.
        keepAlive(request, started);
        return started;
      },
      PUT: async ({ request }) => {
        const userId = await tester(request);
        if (!userId) return notFound();
        const { saveCheckResult } = await import("@/lib/live/voice-check.server");
        const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
        const { endReportedCall } = await import("@/lib/live/voice-minutes.server");
        const { keepAlive } = await import("@/lib/api/keep-alive.server");
        const report = (await request
          .clone()
          .json()
          .catch(() => ({}))) as Record<string, unknown>;
        // An end that cannot be saved is made up for by the next call; the numbers are kept all the same.
        await endReportedCall(supabaseAdmin as never, userId, report ?? {}, (work) =>
          keepAlive(request, work),
        ).catch(() => console.error("[live] the reported end was not saved"));
        return saveCheckResult(request, userId, supabaseAdmin as never);
      },
    },
  },
});
