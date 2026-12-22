import { Buffer } from "node:buffer";
import { account, bundle, requireMatch, snapshot } from "./apple-status";
import { isAppUserId } from "./revenuecat";
import { readBodyCapped } from "./store-sync.server";

// Existing com.restpilotai.app listing confirmed by White Glove run 50722160479.
const restPilotAppId = 6849996668;

export function appleConfigured(env = process.env) {
  return (
    env.IAP_ENABLED === "true" &&
    env.IAP_PROVIDER === "storekit2" &&
    env.IAP_HONOR_SANDBOX !== "true" &&
    ["Production", "Sandbox"].includes(env.APPLE_STORE_ENVIRONMENT || "") &&
    (env.APPLE_STORE_APP_ID === undefined || env.APPLE_STORE_APP_ID === String(restPilotAppId)) &&
    /^\d+$/.test(env.APPLE_STORE_GROUP_ID || "") &&
    !!env.APPLE_STORE_ISSUER_ID &&
    !!env.APPLE_STORE_KEY_ID &&
    !!env.APPLE_STORE_PRIVATE_KEY &&
    !!env.APPLE_STORE_ROOTS_BASE64
  );
}

export async function reconcile(request: Request, user?: string) {
  const env = process.env;
  if (!appleConfigured(env)) return new Response(null, { status: 404 });
  const notification = user === undefined;
  try {
    const body = await readBodyCapped(request, 65536);
    if (!body) return new Response(null, { status: 400 });
    const payload = JSON.parse(body);
    const signed = notification ? payload.signedPayload : payload.transaction;
    if (typeof signed !== "string" || !signed || (!notification && !isAppUserId(user)))
      return new Response(null, { status: 400 });
    const { Environment, SignedDataVerifier, AppStoreServerAPIClient } =
      await import("@apple/app-store-server-library");
    const live = env.APPLE_STORE_ENVIRONMENT === "Production";
    const environment = live ? Environment.PRODUCTION : Environment.SANDBOX;
    const appId = restPilotAppId;
    const group = env.APPLE_STORE_GROUP_ID!;
    const roots = env
      .APPLE_STORE_ROOTS_BASE64!.split(",")
      .map((s) => Buffer.from(s.trim(), "base64"));
    const verifier = new SignedDataVerifier(roots, true, environment, bundle, appId);
    const event = notification ? await verifier.verifyAndDecodeNotification(signed) : undefined;
    if (notification) {
      requireMatch(event && isAppUserId(event.notificationUUID));
      if (event.notificationType === "TEST") return new Response(null, { status: 200 });
      requireMatch(event.data?.signedTransactionInfo);
    }
    const proof = await verifier.verifyAndDecodeTransaction(
      event?.data?.signedTransactionInfo ?? signed,
    );
    const { id, original } = account(proof, environment, group, user);
    const api = new AppStoreServerAPIClient(
      env.APPLE_STORE_PRIVATE_KEY!.replace(/\\n/g, "\n"),
      env.APPLE_STORE_KEY_ID!,
      env.APPLE_STORE_ISSUER_ID!,
      bundle,
      environment,
    );
    // A replay can trigger a fresh read but can never supply its own entitlement.
    const started = Date.now();
    const current = await api.getAllSubscriptionStatuses(original);
    requireMatch(
      current.bundleId === bundle &&
        current.environment === environment &&
        (!live || current.appAppleId === appId),
    );
    const matches = current.data
      ?.filter((g) => g.subscriptionGroupIdentifier === group)
      .flatMap((g) => g.lastTransactions ?? [])
      .filter((t) => t.originalTransactionId === original);
    requireMatch(matches?.length === 1);
    const last = matches[0];
    requireMatch(last.signedTransactionInfo && last.signedRenewalInfo && last.status);
    const tx = await verifier.verifyAndDecodeTransaction(last.signedTransactionInfo);
    requireMatch(account(tx, environment, group, id).original === original);
    const renewal = await verifier.verifyAndDecodeRenewalInfo(last.signedRenewalInfo);
    const state = snapshot(tx, renewal, last.status, started);
    if (!live) return Response.json({ sandbox: true, active: false });
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const db = supabaseAdmin as unknown as {
      rpc(name: string, params: object): Promise<{ data: unknown; error: unknown }>;
    };
    const result = await db.rpc("apply_verified_apple_status", {
      _uid: id,
      _original: original,
      _state: state,
      _event: event?.notificationUUID ?? null,
    });
    requireMatch(!result.error && typeof result.data === "boolean");
    return Response.json({ active: result.data && state.active });
  } catch {
    // Never log/store JWS, session data or Apple credentials. A notification
    // failure must not be acknowledged as a successful entitlement change.
    return new Response(null, { status: notification ? 503 : 422 });
  }
}
