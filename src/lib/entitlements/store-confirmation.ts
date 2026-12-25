import type { StoreSyncStatus } from "./entitlement.functions";

export type Confirmation =
  /** Premium is open on this account. */
  | { result: "active"; status: StoreSyncStatus }
  /** This iPhone's Apple Account pays for another RestPilot account. */
  | { result: "other"; status: StoreSyncStatus }
  /** The server answered: nothing that counts. */
  | { result: "nothing"; status: StoreSyncStatus }
  /** The server could not be asked. Apple keeps the purchase, so it is asked again later. */
  | { result: "unreachable" };

/** Pauses between questions to our server. Only the question is repeated, never a purchase or a restore. */
export const CONFIRM_PAUSES_MS = [2_000, 5_000];

/** Tells the server what Apple signed and says what came of it. null: another account signed in meanwhile. */
export async function confirmPurchases(
  sync: () => Promise<StoreSyncStatus>,
  stillSignedIn: () => Promise<boolean>,
  wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
): Promise<Confirmation | null> {
  for (let attempt = 0; ; attempt++) {
    const status = await sync().catch((): StoreSyncStatus => ({ error: "unreachable" }));
    if (!(await stillSignedIn())) return null;
    if (!("error" in status)) {
      if (status.entitlement.hasApple) return { result: "active", status };
      return { result: status.held === "other" ? "other" : "nothing", status };
    }
    if (attempt >= CONFIRM_PAUSES_MS.length) return { result: "unreachable" };
    await wait(CONFIRM_PAUSES_MS[attempt]);
    if (!(await stillSignedIn())) return null;
  }
}
