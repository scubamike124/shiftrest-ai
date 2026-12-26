import { createFileRoute } from "@tanstack/react-router";

const notFound = () => Response.json({ error: "Not found" }, { status: 404 });

/** The signed-in tester, or null for everybody else (live-access.server.ts). */
async function tester(request: Request): Promise<string | null> {
  const { mayUseLiveVoice } = await import("@/lib/live/live-access.server");
  if (!(await mayUseLiveVoice(request))) return null;
  const { requireUser } = await import("@/lib/api/auth.server");
  const authed = await requireUser(request);
  return "response" in authed ? null : authed.userId;
}

/**
 * The live voice in the Companion, for testers only.
 * POST: one call (src/lib/live). Body: { sdp, messages, localTime, timezone }; x-live-engine names the voice.
 * PUT: the page says that its call is over, however it ended: the call is closed here, whatever has become of
 * the server that ran it, and its numbers are kept (times, lengths, codes; never a word that was said).
 */
export const Route = createFileRoute("/api/live")({
  server: {
    handlers: {
      POST: async ({ request }) => {
        const userId = await tester(request);
        if (!userId) return notFound();
        const { LIVE_ENGINE } = await import("@/lib/live/live-access.server");
        const { startLiveCall } = await import("@/lib/live/start-call.server");
        const asked = request.headers.get("x-live-engine");
        const engine = asked === "direct" || asked === "gateway" ? asked : LIVE_ENGINE;
        const { keepAlive } = await import("@/lib/api/keep-alive.server");
        const started = startLiveCall(request, userId, { engine });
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
        const report = (await request
          .clone()
          .json()
          .catch(() => ({}))) as Record<string, unknown>;
        // An end that cannot be saved is made up for by the next call; the numbers are kept all the same.
        await endReportedCall(supabaseAdmin as never, userId, report ?? {}).catch(() =>
          console.error("[live] the reported end was not saved"),
        );
        return saveCheckResult(request, userId, supabaseAdmin as never);
      },
    },
  },
});
