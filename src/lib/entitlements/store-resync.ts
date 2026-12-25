import { nothingSigned, type SignedPurchases } from "./app-store-products";
import type { StoreSyncStatus } from "./entitlement.functions";

// Tells the server what this iPhone's Apple Account holds: when the app opens, when it comes back to the front, and
// when Apple announces a change. Renewals and refunds normally reach the server through Apple's notifications; this
// covers a late one, a purchase the server never heard of because the connection broke, and a new phone.
// It never shows anything and never starts a purchase or a restore.

/** The same signed texts are not sent again within this time; new ones go at once. */
export const RESEND_AFTER_MS = 6 * 60 * 60 * 1000;

export interface StoreSyncDeps {
  available(): boolean;
  read(): Promise<SignedPurchases>;
  sync(purchases: SignedPurchases): Promise<StoreSyncStatus>;
  now(): number;
}

export type StoreSyncOutcome = "unavailable" | "nothing" | "known" | "synced" | "failed";

/** One per signed-in account. */
export function createStoreSync(deps: StoreSyncDeps) {
  let sent = "";
  let sentAt = 0;
  let queue: Promise<unknown> = Promise.resolve();
  async function run(given?: SignedPurchases): Promise<StoreSyncOutcome> {
    if (!deps.available()) return "unavailable";
    try {
      const purchases = given ?? (await deps.read());
      if (nothingSigned(purchases)) return "nothing";
      const texts = JSON.stringify(purchases);
      if (texts === sent && deps.now() - sentAt < RESEND_AFTER_MS) return "known";
      if ("error" in (await deps.sync(purchases))) return "failed";
      sent = texts;
      sentAt = deps.now();
      return "synced";
    } catch {
      return "failed";
    }
  }
  /** One at a time: opening the app and coming to the front often happen together. */
  return (given?: SignedPurchases): Promise<StoreSyncOutcome> => {
    const next = queue.then(() => run(given));
    queue = next;
    return next;
  };
}
