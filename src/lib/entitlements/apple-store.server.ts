// Server only: what Apple's signed App Store data is worth for RestPilot Premium.
//
// Two ways in, one path: the signed-in app reports what StoreKit holds (entitlement.functions.ts), and Apple posts its
// notifications (routes/api/public/app-store/notifications.ts). Neither is believed: every text must carry Apple's
// signature (apple-jws.ts), then the rules below decide, then public.apple_record (docs/storekit) stores the newest
// state and keeps whose subscription it is.
//
// Production and sandbox. Apple signs both with the same certificates and writes inside the signed text which one it
// is; nobody else can choose that word. A sandbox purchase can only be made in a build Apple marks for testing:
// TestFlight, App Review and Apple's sandbox testers. The App Store version always buys in Production, so a customer
// never holds a sandbox purchase. Sandbox purchases must open Premium, because App Review buys that way against this
// very server. They are stored apart as "sandbox", never touch a "live" record, count for a week at most, and can be
// switched off with IAP_HONOR_SANDBOX="false".

import {
  AppleSignatureError,
  readRenewal,
  readTransaction,
  verifyAppleJws,
  type AppleEnvironment,
  type AppleJwsOptions,
  type StoreRenewal,
  type StoreTransaction,
} from "./apple-jws";
import {
  APP_STORE_BUNDLE_ID,
  isAccountId,
  planForProduct,
  type SignedPurchases,
} from "./app-store-products";
import { appleEnvironmentsFrom, type BillingEnvironment } from "./merge";
import { isMissingRelationError, StoreNotReadyError } from "./store-errors";

/** Whose a subscription is, seen from the account that asked. */
export type Ownership = "mine" | "other" | "none";
type Env = Record<string, string | undefined>;
type Rpc = {
  rpc(name: string, args: Record<string, unknown>): PromiseLike<{ data: unknown; error: unknown }>;
};

const stored = (environment: AppleEnvironment): BillingEnvironment =>
  environment === "Production" ? "live" : "sandbox";

/** Why a correctly signed transaction is still not one to honour; null when it is. */
export function refusalFor(t: StoreTransaction, env: Env): string | null {
  if (t.bundleId !== APP_STORE_BUNDLE_ID) return "bundle";
  if (t.type !== "Auto-Renewable Subscription") return "type";
  if (!planForProduct(t.productId)) return "product";
  if (t.familyShared) return "family";
  if (t.upgraded) return "upgraded";
  if (t.expiresAt === null) return "expiry";
  if (!appleEnvironmentsFrom(env).includes(stored(t.environment))) return "environment";
  return null;
}

/** Runs a check; a text Apple did not sign is null (logged by its short code, never its content). */
async function signedOrNull<T>(what: string, check: () => Promise<T | null>): Promise<T | null> {
  try {
    return await check();
  } catch (error) {
    if (!(error instanceof AppleSignatureError)) throw error;
    console.warn(`[app-store] ${what} refused: ${error.message}`);
    return null;
  }
}

const iso = (ms: number | null): string | null => (ms === null ? null : new Date(ms).toISOString());

async function record(
  admin: unknown,
  t: StoreTransaction,
  renewal: StoreRenewal | null,
  claimant: string | null,
): Promise<Ownership> {
  const { data, error } = await (admin as Rpc).rpc("apple_record", {
    _transaction: {
      environment: stored(t.environment),
      original_transaction_id: t.originalTransactionId,
      transaction_id: t.transactionId,
      // Only an account id is worth storing; anything else is as good as none.
      account_token: isAccountId(t.appAccountToken) ? t.appAccountToken : null,
      product_id: t.productId,
      purchased_at: iso(t.purchasedAt),
      expires_at: iso(t.expiresAt),
      revoked_at: iso(t.revokedAt),
      signed_at: iso(t.signedAt),
    },
    _renewal: renewal && {
      environment: stored(renewal.environment),
      original_transaction_id: renewal.originalTransactionId,
      auto_renew: renewal.autoRenew,
      grace_until: iso(renewal.graceUntil),
      billing_retry: renewal.billingRetry,
      signed_at: iso(renewal.signedAt),
    },
    _claimant: claimant,
  });
  if (error) {
    if (isMissingRelationError(error)) throw new StoreNotReadyError();
    // Never swallowed: the app asks again, Apple sends again.
    throw new Error("The App Store record could not be saved");
  }
  return data === "mine" || data === "other" ? data : "none";
}

/**
 * The app's report for the signed-in account. `userId` comes from the verified session, never from the request.
 * Answers whose the subscription is that this iPhone's Apple Account holds NOW: a purchase that ended long ago for
 * another account does not matter to anyone.
 */
export async function recordPurchases(
  admin: unknown,
  userId: string,
  purchases: SignedPurchases,
  env: Env,
  options: AppleJwsOptions = {},
): Promise<Ownership> {
  if (!isAccountId(userId)) throw new Error("Invalid account id");
  const renewals = new Map<string, StoreRenewal>();
  for (const jws of purchases.renewals) {
    const r = await signedOrNull("renewal", async () =>
      readRenewal(await verifyAppleJws(jws, options)),
    );
    if (!r) continue;
    const key = `${r.environment}:${r.originalTransactionId}`;
    if ((renewals.get(key)?.signedAt ?? 0) <= r.signedAt) renewals.set(key, r);
  }
  let answer: Ownership = "none";
  for (const [list, current] of [
    [purchases.past, false],
    [purchases.held, true],
  ] as const) {
    for (const jws of list) {
      const t = await signedOrNull("transaction", async () =>
        readTransaction(await verifyAppleJws(jws, options)),
      );
      if (!t) continue;
      const refusal = refusalFor(t, env);
      if (refusal) {
        console.warn(`[app-store] transaction refused: ${refusal}`);
        continue;
      }
      const renewal = renewals.get(`${t.environment}:${t.originalTransactionId}`) ?? null;
      const owner = await record(admin, t, renewal, userId);
      if (current && (owner === "mine" || (owner === "other" && answer === "none"))) answer = owner;
    }
  }
  return answer;
}

/**
 * One App Store Server Notification, version 2 ({ signedPayload }). Throws AppleSignatureError when Apple did not sign
 * it. Every notification about a subscription carries its current signed state, so the state is recorded and the kind
 * of notification need not be interpreted: a renewal brings a later end, a refund a revocation date, a reversed refund
 * none, a billing problem a grace date or none.
 */
export async function recordNotification(
  admin: unknown,
  body: unknown,
  env: Env,
  options: AppleJwsOptions = {},
): Promise<"recorded" | "nothing"> {
  const signedPayload =
    typeof body === "object" && body !== null
      ? (body as { signedPayload?: unknown }).signedPayload
      : null;
  const { data } = await verifyAppleJws(signedPayload, options);
  if (typeof data !== "object" || data === null) return "nothing";
  const { bundleId, signedTransactionInfo, signedRenewalInfo } = data as Record<string, unknown>;
  if (bundleId !== APP_STORE_BUNDLE_ID || typeof signedTransactionInfo !== "string")
    return "nothing";
  const t = readTransaction(await verifyAppleJws(signedTransactionInfo, options));
  if (!t || refusalFor(t, env)) return "nothing";
  const renewal =
    typeof signedRenewalInfo === "string"
      ? readRenewal(await verifyAppleJws(signedRenewalInfo, options))
      : null;
  await record(admin, t, renewal, null);
  return "recorded";
}
