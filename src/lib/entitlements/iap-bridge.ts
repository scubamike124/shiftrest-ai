// The website's side of the "RestPilotStore" plugin in the iPhone app: Apple's StoreKit 2, no third party.
//
// The app loads this site, so nothing here imports the plugin: the app's bridge offers window.Capacitor.nativePromise
// and lists installed plugins in PluginHeaders. Everything is inert outside the app and in builds without the plugin.
// The plugin only hands over what Apple signed; whether that is worth anything is decided on the server.

import { isNativeApp } from "@/lib/native-app";
import {
  planForProduct,
  signedPurchases,
  type SignedPurchases,
  type AppStorePlan,
} from "./app-store-products";
import type { Surface } from "./paywall-policy";

type Handle = { remove?: () => unknown };
type NativeBridge = {
  nativePromise?: (plugin: string, method: string, options?: unknown) => Promise<unknown>;
  addListener?: (
    plugin: string,
    event: string,
    callback: (data: unknown) => void,
  ) => Handle | Promise<Handle>;
  PluginHeaders?: { name?: string }[];
  getPlatform?: () => string;
};

const PLUGIN = "RestPilotStore";

/** One plan as the App Store sells it to this person. The price is Apple's own text: never rebuild or convert it. */
export interface StoreProduct {
  id: string;
  plan: AppStorePlan;
  price: string;
}
export interface StoreState {
  /** False when this iPhone may not buy (Screen Time, a managed device). */
  canPay: boolean;
  products: StoreProduct[];
  purchases: SignedPurchases;
}
export type BuyResult =
  | { outcome: "bought"; purchases: SignedPurchases }
  | { outcome: "pending" }
  | { outcome: "cancelled" };

export type StoreErrorCode = "CANCELLED" | "OFFLINE" | "UNAVAILABLE" | "BUSY" | "FAILED";
export function storeErrorCode(error: unknown): StoreErrorCode {
  const code = (error as { code?: unknown } | null)?.code;
  return code === "CANCELLED" || code === "OFFLINE" || code === "UNAVAILABLE" || code === "BUSY"
    ? code
    : "FAILED";
}

function nativeBridge(): NativeBridge | null {
  if (typeof window === "undefined") return null;
  return (window as unknown as { Capacitor?: NativeBridge }).Capacitor ?? null;
}

export function currentSurface(): Surface {
  if (!isNativeApp()) return "web";
  try {
    return nativeBridge()?.getPlatform?.() === "ios" ? "ios" : "other_native";
  } catch {
    return "other_native";
  }
}

/** This iPhone build can sell Premium. Whether the server can record it is asked separately (iapReady). */
export function iapAvailable(): boolean {
  if (currentSurface() !== "ios") return false;
  const cap = nativeBridge();
  return (
    typeof cap?.nativePromise === "function" &&
    Array.isArray(cap.PluginHeaders) &&
    cap.PluginHeaders.some((h) => h?.name === PLUGIN)
  );
}

async function call(
  method: string,
  options: Record<string, unknown> = {},
): Promise<Record<string, unknown>> {
  const cap = nativeBridge();
  if (!iapAvailable() || !cap?.nativePromise)
    throw Object.assign(new Error("No store in this build"), { code: "UNAVAILABLE" });
  return ((await cap.nativePromise(PLUGIN, method, options)) ?? {}) as Record<string, unknown>;
}

function storeState(raw: Record<string, unknown>): StoreState {
  const products: StoreProduct[] = [];
  for (const p of Array.isArray(raw.products) ? (raw.products as Record<string, unknown>[]) : []) {
    const plan = planForProduct(p?.id);
    if (plan && typeof p.price === "string" && p.price && !products.some((x) => x.plan === plan))
      products.push({ id: p.id as string, plan, price: p.price });
  }
  return { canPay: raw.canPay !== false, products, purchases: signedPurchases(raw) };
}

/** The plans, and what this iPhone's Apple Account holds. Shows nothing and asks nothing. */
export const readStore = async (): Promise<StoreState> => storeState(await call("state"));
/** Asks Apple again; Apple may ask the person to sign in. */
export const restoreStore = async (): Promise<StoreState> => storeState(await call("restore"));

/** Opens Apple's payment sheet. `account` is signed into the purchase by Apple, so it can belong to nobody else. */
export async function buy(product: string, account: string): Promise<BuyResult> {
  try {
    const raw = await call("buy", { product, account });
    if (raw.outcome === "pending") return { outcome: "pending" };
    if (raw.outcome === "cancelled") return { outcome: "cancelled" };
    const purchases = signedPurchases(raw);
    if (
      raw.outcome === "bought" &&
      typeof raw.jws === "string" &&
      !purchases.held.includes(raw.jws)
    )
      purchases.held.unshift(raw.jws);
    if (raw.outcome !== "bought" || purchases.held.length === 0)
      throw new Error("Unexpected answer from the store");
    return { outcome: "bought", purchases: signedPurchases(purchases) };
  } catch (error) {
    if (storeErrorCode(error) === "CANCELLED") return { outcome: "cancelled" };
    throw error;
  }
}

/** Apple's own page for changing or cancelling, over the app. */
export async function manageStoreSubscription(): Promise<void> {
  await call("manage");
}

/** Purchases that arrive outside a tap: a renewal, an approval by a parent, a refund. Returns the way to stop. */
export function onStoreChanged(callback: (purchases: SignedPurchases) => void): () => void {
  const cap = nativeBridge();
  if (!iapAvailable() || typeof cap?.addListener !== "function") return () => {};
  let stopped = false;
  let handle: Handle | null = null;
  void Promise.resolve(
    cap.addListener(PLUGIN, "changed", (data) => {
      if (!stopped) callback(signedPurchases(data));
    }),
  )
    .then((h) => {
      handle = h;
      if (stopped) void h?.remove?.();
    })
    .catch(() => undefined);
  return () => {
    stopped = true;
    void handle?.remove?.();
  };
}

/** Apple's page for managing subscriptions, for the website. */
export const APPLE_SUBSCRIPTIONS_URL = "https://apps.apple.com/account/subscriptions";
