// Server-side duplicate-billing guard for website Stripe checkout.
//
// Called by createCheckoutSession (only reached when website checkout is
// enabled), unless App Store sales are switched off. It refuses to create a
// Stripe checkout session for a user who already has an active App Store
// subscription. It fails closed: if the App Store status cannot be read, no
// checkout is created. The one exception is a missing store_entitlements
// table (migration not applied yet): then no App Store subscription can be
// recorded at all, so there is nothing to collide with. Tested in
// tests/subscription-lifecycle.test.mjs.

import { mergeEntitlements, type StoreEntitlementRow } from "./merge";
import { isMissingRelationError } from "./store-errors";
import { appSellsPremium } from "./store-switch";

export const APPLE_ACTIVE_CHECKOUT_MESSAGE =
  "You already have RestPilot Premium through the App Store. Manage it in iPhone Settings → your name → Subscriptions.";
export const APPLE_STATUS_UNAVAILABLE_MESSAGE =
  "We couldn't check your existing subscriptions. Please try again in a minute.";

interface StoreReader {
  from(table: "store_entitlements"): {
    select(columns: string): {
      eq(column: "user_id", value: string): PromiseLike<{ data: unknown; error: unknown }>;
    };
  };
}

/** Returns an error message when checkout must be refused, or null to proceed. */
export async function appleSubscriptionBlocksCheckout(
  userId: string,
  vars: Record<string, string | undefined>,
  now = Date.now(),
): Promise<string | null> {
  if (!appSellsPremium(vars)) return null;
  let result: { data: unknown; error: unknown };
  try {
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    result = await (supabaseAdmin as unknown as StoreReader)
      .from("store_entitlements")
      .select("environment, plan, period_type, expires_at, grace_expires_at, will_renew")
      .eq("user_id", userId);
  } catch {
    return APPLE_STATUS_UNAVAILABLE_MESSAGE;
  }
  if (result.error && isMissingRelationError(result.error)) {
    console.warn("[iap] store_entitlements missing (migration not applied); checkout guard inert");
    return null;
  }
  if (result.error || !Array.isArray(result.data)) return APPLE_STATUS_UNAVAILABLE_MESSAGE;
  const merged = mergeEntitlements([], result.data as StoreEntitlementRow[], {
    stripeEnvironment: null,
    // A test purchase (TestFlight, App Review) costs nothing, so it is no reason to refuse a real one.
    appleEnvironments: ["live"],
    now,
  });
  return merged.hasApple ? APPLE_ACTIVE_CHECKOUT_MESSAGE : null;
}
