import { createFileRoute } from "@tanstack/react-router";
import { AppleSignatureError } from "@/lib/entitlements/apple-jws";
import { recordNotification } from "@/lib/entitlements/apple-store.server";
import { isStoreNotReady } from "@/lib/entitlements/store-errors";

const MAX_BODY = 200_000;

/**
 * App Store Server Notifications, version 2: renewals, refunds, expiry, billing problems. The same address is entered
 * for production and sandbox in App Store Connect; the signed text says which one it is.
 *
 * Public by necessity (Apple holds no key of ours), so nothing is believed without Apple's signature.
 * 400: not from Apple, nothing changed. 500 or 503: our own failure, so Apple sends it again.
 */
export async function handleStoreNotification(request: Request): Promise<Response> {
  let body: unknown;
  try {
    if (Number(request.headers.get("content-length") ?? "0") > MAX_BODY)
      return new Response("Too large", { status: 413 });
    const text = await request.text();
    if (text.length > MAX_BODY) return new Response("Too large", { status: 413 });
    body = JSON.parse(text);
  } catch {
    return new Response("Bad request", { status: 400 });
  }
  try {
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    await recordNotification(supabaseAdmin, body, process.env);
    return Response.json({ received: true });
  } catch (error) {
    if (error instanceof AppleSignatureError) {
      console.warn(`[app-store] notification refused: ${error.message}`);
      return new Response("Not signed by the App Store", { status: 400 });
    }
    if (isStoreNotReady(error)) return new Response("Not set up yet", { status: 503 });
    console.error(
      "[app-store] notification failed:",
      error instanceof Error ? error.message : "unknown error",
    );
    return new Response("Notification processing failed", { status: 500 });
  }
}

export const Route = createFileRoute("/api/public/app-store/notifications")({
  server: { handlers: { POST: ({ request }) => handleStoreNotification(request) } },
});
