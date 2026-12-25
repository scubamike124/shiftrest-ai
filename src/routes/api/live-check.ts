import { createFileRoute } from "@tanstack/react-router";

/**
 * The voice check (/lab/pilot-realtime). Testers and admins only (the lab gate); everybody else
 * gets 404. GET: may I? POST: one check call. PUT: the numbers of a finished step.
 */
async function enter(request: Request) {
  const { requireLabAccess } = await import("@/lib/api/lab-gate.server");
  const { requireUser } = await import("@/lib/api/auth.server");
  if (await requireLabAccess(request)) return null;
  const user = await requireUser(request);
  if ("response" in user) return null;
  const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
  return { userId: user.userId, admin: supabaseAdmin as never };
}
const notFound = () => Response.json({ code: "not_found" }, { status: 404 });

export const Route = createFileRoute("/api/live-check")({
  server: {
    handlers: {
      GET: async ({ request }) => {
        const who = await enter(request);
        if (!who) return notFound();
        const { checkState, callState } = await import("@/lib/live/voice-check.server");
        const id = new URL(request.url).searchParams.get("call");
        return id ? callState(who.admin, id) : checkState(who.admin);
      },
      POST: async ({ request }) => {
        const who = await enter(request);
        if (!who) return notFound();
        const { startCheckCall } = await import("@/lib/live/voice-check.server");
        return startCheckCall(request, who.userId, who.admin);
      },
      PUT: async ({ request }) => {
        const who = await enter(request);
        if (!who) return notFound();
        const { saveCheckResult } = await import("@/lib/live/voice-check.server");
        return saveCheckResult(request, who.userId, who.admin);
      },
    },
  },
});
