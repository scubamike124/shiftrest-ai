import { createFileRoute } from "@tanstack/react-router";
import { requireUser } from "@/lib/api/auth.server";
import { enforceRateLimit } from "@/lib/api/ratelimit.server";
import { appleConfigured, reconcile } from "@/lib/entitlements/apple.server";

export const Route = createFileRoute("/api/storekit")({
  server: {
    handlers: {
      POST: async ({ request }) => {
        if (!appleConfigured()) return new Response(null, { status: 404 });
        const auth = await requireUser(request);
        if ("response" in auth) return auth.response;
        const limit = await enforceRateLimit(auth.userId, {
          bucket: "storekit",
          limit: 6,
          windowSec: 60,
        });
        return limit ?? reconcile(request, auth.userId);
      },
    },
  },
});
