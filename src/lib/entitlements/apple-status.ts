// Only call after Apple signature verification. No local purchase flag grants access.
import type {
  JWSTransactionDecodedPayload as Tx,
  JWSRenewalInfoDecodedPayload as Renewal,
} from "@apple/app-store-server-library";
import { isAppUserId, planForProduct } from "./revenuecat";

export const bundle = "com.restpilotai.app";
export function requireMatch(ok: unknown): asserts ok {
  if (!ok) throw new Error("Apple subscription could not be verified");
}

export function account(tx: Tx, environment: string, group: string, user?: string) {
  const id = tx.appAccountToken?.toLowerCase();
  requireMatch(
    isAppUserId(id) &&
      (!user || user === id) &&
      tx.bundleId === bundle &&
      tx.environment === environment &&
      tx.subscriptionGroupIdentifier === group &&
      tx.inAppOwnershipType === "PURCHASED" &&
      tx.type === "Auto-Renewable Subscription" &&
      planForProduct(tx.productId) &&
      tx.originalTransactionId &&
      /^\d{1,32}$/.test(tx.originalTransactionId),
  );
  return { id, original: tx.originalTransactionId };
}

export function snapshot(tx: Tx, renewal: Renewal, status: number, now: number) {
  const plan = planForProduct(tx.productId);
  requireMatch(
    plan &&
      tx.originalTransactionId &&
      renewal.originalTransactionId === tx.originalTransactionId &&
      renewal.environment === tx.environment &&
      (!renewal.appAccountToken ||
        renewal.appAccountToken.toLowerCase() === tx.appAccountToken?.toLowerCase()) &&
      [1, 2, 3, 4, 5].includes(status) &&
      Number.isSafeInteger(tx.expiresDate) &&
      tx.expiresDate! > 0,
  );
  const grace = status === 4 ? renewal.gracePeriodExpiresDate : undefined;
  if (status === 4) requireMatch(Number.isSafeInteger(grace) && grace! > 0);
  const active =
    !tx.isUpgraded &&
    tx.revocationDate == null &&
    ((status === 1 && tx.expiresDate! > now) || (status === 4 && grace! > now));
  return {
    product_id: tx.productId,
    plan,
    active,
    expires_at: active ? new Date(tx.expiresDate!).toISOString() : null,
    grace_expires_at: active && grace ? new Date(grace).toISOString() : null,
    period_type: tx.offerDiscountType === "FREE_TRIAL" ? "trial" : "normal",
    will_renew: active && renewal.autoRenewStatus === 1,
    billing_issue: status === 3 || status === 4,
    snapshot_at: new Date(now).toISOString(),
  };
}
