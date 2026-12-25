import { createServerFn } from "@tanstack/react-start";
import type { SupabaseClient } from "@supabase/supabase-js";
import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";
import type { Database } from "@/integrations/supabase/types";
import { paymentsClientToken } from "@/lib/billing-flags";
import {
  appleEnvironmentsFrom,
  mergeEntitlements,
  statusStripeEnvironment,
  type Entitlement,
  type StoreEntitlementRow,
  type StripeSubscriptionRow,
} from "./merge";
import type { Ownership } from "./apple-store.server";
import { signedPurchases } from "./app-store-products";
import { isMissingRelationError, isStoreNotReady } from "./store-errors";
import { appSellsPremium } from "./store-switch";

export type EntitlementStatus =
  | {
      entitlement: Entitlement;
      appleManagementUrl: string | null;
      /** The server can record a purchase: the database change of docs/storekit
       *  is applied and sales are not switched off. The app offers a purchase
       *  only when this is true, so nobody pays Apple for nothing. */
      iapReady: boolean;
    }
  | { error: string; retryAfterMs?: number };

const APPLE_SUBSCRIPTIONS_URL = "https://apps.apple.com/account/subscriptions";
const UNAVAILABLE = "Subscription status is unavailable. Please try again.";
const IAP_UNAVAILABLE = "In-app purchases are not available yet.";

function serverEnv(): Record<string, string | undefined> {
  // The build's publishable Stripe token tells which Stripe environment's rows
  // count (same as the website), when PAYMENTS_ENVIRONMENT is not set.
  return {
    ...(process.env as Record<string, string | undefined>),
    VITE_PAYMENTS_CLIENT_TOKEN: paymentsClientToken() || undefined,
  };
}

type StoreRow = StoreEntitlementRow & { management_url: string | null };
/** apple_subscriptions is not in the generated types until the owner applies
 *  docs/storekit; read both through a narrow untyped view. */
interface StoreReader {
  from(table: "store_entitlements" | "apple_subscriptions"): {
    select(columns: string): {
      eq(column: "user_id", value: string): PromiseLike<{ data: unknown; error: unknown }>;
    };
  };
}

let warnedMissing = false;
function warnMissingTable() {
  if (warnedMissing) return;
  warnedMissing = true;
  console.warn(
    "[app-store] docs/storekit is not applied: App Store purchases are off, everything else works",
  );
}

async function readStatus(
  supabase: SupabaseClient<Database>,
  userId: string,
): Promise<EntitlementStatus> {
  const env = serverEnv();
  const stripe = await supabase
    .from("subscriptions")
    .select("status, price_id, current_period_end, cancel_at_period_end, environment")
    .eq("user_id", userId);
  // Fail closed: an unreadable status must never turn into a buy button.
  if (stripe.error || !Array.isArray(stripe.data)) return { error: UNAVAILABLE };
  let storeRows: StoreRow[] = [];
  let storeReady = false;
  const apple = appleEnvironmentsFrom(env);
  if (apple.length) {
    // Store rows are backend-only. Scope the service read to the verified
    // middleware identity. Stripe above stays on the user's RLS client.
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const db = supabaseAdmin as unknown as StoreReader;
    const [store, owned] = await Promise.all([
      db
        .from("store_entitlements")
        .select(
          "environment, plan, period_type, expires_at, grace_expires_at, will_renew, management_url",
        )
        .eq("user_id", userId),
      db.from("apple_subscriptions").select("environment").eq("user_id", userId),
    ]);
    if ([store, owned].some((x) => x.error && isMissingRelationError(x.error))) {
      warnMissingTable(); // Not applied: Apple is inert, Stripe status still works.
    } else if (store.error || owned.error || !Array.isArray(store.data)) {
      return { error: UNAVAILABLE };
    } else {
      storeRows = store.data as StoreRow[];
      storeReady = true;
    }
  }
  const entitlement = mergeEntitlements(stripe.data satisfies StripeSubscriptionRow[], storeRows, {
    stripeEnvironment: statusStripeEnvironment(env),
    appleEnvironments: storeReady ? apple : [],
  });
  const appleManagementUrl = entitlement.hasApple
    ? (storeRows.find((r) => typeof r.management_url === "string")?.management_url ??
      APPLE_SUBSCRIPTIONS_URL)
    : null;
  return { entitlement, appleManagementUrl, iapReady: storeReady };
}

/** The signed-in user's merged entitlement across Stripe and the App Store. */
export const getEntitlementStatus = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }): Promise<EntitlementStatus> => {
    try {
      return await readStatus(context.supabase, context.userId);
    } catch {
      return { error: UNAVAILABLE };
    }
  });

/** The account's Premium status, and whose the subscription is that this iPhone's Apple Account holds. */
export type StoreSyncStatus = EntitlementStatus & { held?: Ownership };

const SYNC_LIMIT = { bucket: "app-store", limit: 20, windowSec: 60 } as const;

/** The iPhone app reports Apple's signed purchases after a purchase, a restore, or on opening. The account always comes
 *  from the verified session. What the texts are worth is decided in apple-store.server.ts. */
export const syncMyStoreEntitlement = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((data: unknown) => signedPurchases(data))
  .handler(async ({ context, data }): Promise<StoreSyncStatus> => {
    const env = serverEnv();
    if (!appSellsPremium(env)) return { error: IAP_UNAVAILABLE };
    const { enforceRateLimit } = await import("@/lib/api/ratelimit.server");
    const limited = await enforceRateLimit(context.userId, SYNC_LIMIT);
    if (limited) {
      return {
        error: "Still checking with the App Store. Please try again in a minute.",
        retryAfterMs: Number(limited.headers.get("retry-after") ?? "60") * 1000,
      };
    }
    let held: Ownership;
    try {
      const [{ recordPurchases }, { supabaseAdmin }] = await Promise.all([
        import("./apple-store.server"),
        import("@/integrations/supabase/client.server"),
      ]);
      held = await recordPurchases(supabaseAdmin, context.userId, data, env);
    } catch (error) {
      if (isStoreNotReady(error)) {
        warnMissingTable();
        return { error: IAP_UNAVAILABLE };
      }
      console.error(
        "[app-store] sync failed:",
        error instanceof Error ? error.message : "unknown error",
      );
      return {
        error: "Couldn't confirm your App Store purchase yet. Please try again in a minute.",
      };
    }
    try {
      return { ...(await readStatus(context.supabase, context.userId)), held };
    } catch {
      return { error: UNAVAILABLE };
    }
  });
