import { createFileRoute } from "@tanstack/react-router";

/** POST /api/live: one live voice call (src/lib/live). Body: { sdp, messages, localTime, timezone }. */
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
        return startLiveCall(request, authed.userId, { engine, detail: test });
      },
    },
  },
});
