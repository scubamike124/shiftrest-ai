import { createFileRoute } from "@tanstack/react-router";

/**
 * White Glove (Amber HQ) asks here for a fresh App Review sign-in. No secret is involved: this site asks HQ whether it
 * really sent the request (lib/reviewer-account.server.ts, docs/reviewer-account.md).
 */
export const Route = createFileRoute("/api/public/reviewer-account")({
  server: {
    handlers: {
      POST: async ({ request }) => {
        const { handleReviewerAccount } = await import("@/lib/reviewer-account.server");
        return handleReviewerAccount(request);
      },
    },
  },
});
