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
 * PUT: the numbers of a finished call (times, lengths, codes; never a word that was said).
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
        return startLiveCall(request, userId, { engine });
      },
      PUT: async ({ request }) => {
        const userId = await tester(request);
        if (!userId) return notFound();
        const { saveCheckResult } = await import("@/lib/live/voice-check.server");
        const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
        return saveCheckResult(request, userId, supabaseAdmin as never);
      },
    },
  },
});
