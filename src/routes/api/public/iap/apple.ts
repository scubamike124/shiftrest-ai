import { createFileRoute } from "@tanstack/react-router";
import { reconcile } from "@/lib/entitlements/apple.server";
export const Route = createFileRoute("/api/public/iap/apple")({
  server: { handlers: { POST: ({ request }) => reconcile(request) } },
});
