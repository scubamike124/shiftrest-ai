// What RestPilot sells in the App Store. The ids are permanent (App Store Connect) and match the Stripe lookup keys.
// Prices live in App Store Connect only: the app shows Apple's own text, never a constant.

export const APP_STORE_BUNDLE_ID = "com.restpilotai.app";

export const APP_STORE_PRODUCTS = Object.freeze({
  restpilot_monthly: "monthly",
  restpilot_annual: "annual",
} as const);
export type AppStoreProductId = keyof typeof APP_STORE_PRODUCTS;
export type AppStorePlan = (typeof APP_STORE_PRODUCTS)[AppStoreProductId];

export function planForProduct(productId: unknown): AppStorePlan | null {
  return typeof productId === "string" &&
    Object.prototype.hasOwnProperty.call(APP_STORE_PRODUCTS, productId)
    ? APP_STORE_PRODUCTS[productId as AppStoreProductId]
    : null;
}

/** RestPilot account ids are UUIDs. */
export function isAccountId(value: unknown): value is string {
  return (
    typeof value === "string" &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)
  );
}

/** What the app hands to the server: Apple's signed texts, exactly as StoreKit gave them. */
export interface SignedPurchases {
  /** What this Apple Account holds now. */
  held: string[];
  /** The last transaction of a subscription it no longer holds (expired, refunded). */
  past: string[];
  /** Signed renewal information: does it renew, and until when does a billing grace period run. */
  renewals: string[];
}

/** One subscription group with two plans; more than this is not a real device. */
export const MAX_SIGNED = 4;
const SIGNED_TEXT = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;

function signedList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const texts = value.filter(
    (v): v is string => typeof v === "string" && v.length <= 20_000 && SIGNED_TEXT.test(v),
  );
  return [...new Set(texts)].slice(0, MAX_SIGNED);
}

/** Keeps only what has the shape of signed text. Whether Apple signed it is checked on the server. */
export function signedPurchases(value: unknown): SignedPurchases {
  const v = (typeof value === "object" && value !== null ? value : {}) as Record<string, unknown>;
  return { held: signedList(v.held), past: signedList(v.past), renewals: signedList(v.renewals) };
}

export const nothingSigned = (p: SignedPurchases): boolean =>
  p.held.length === 0 && p.past.length === 0;
