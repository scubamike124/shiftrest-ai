import type { EntitlementStatus } from "./entitlement.functions";

type Action = "purchase" | "restore";

// A foreground sync may have consumed the per-user cooldown just before
// the App Store sheet closed. Retry only the server lookup, never the SDK action.
export async function confirmStoreChange(
  action: Action,
  sync: () => Promise<EntitlementStatus>,
  stillSignedIn: () => Promise<boolean>,
  wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
) {
  let status = await sync();
  if (
    "error" in status &&
    status.retryAfterMs &&
    status.retryAfterMs > 0 &&
    status.retryAfterMs <= 10_000
  ) {
    await wait(status.retryAfterMs);
    if (!(await stillSignedIn())) return null;
    status = await sync();
  }
  if (!(await stillSignedIn())) return null;
  if ("error" in status) return { status, message: status.error };
  const confirmed = status.entitlement.hasApple;
  const message =
    action === "restore"
      ? confirmed
        ? "Purchases restored."
        : "No active App Store subscription was confirmed for this account. Check your Apple Account and RestPilot sign-in."
      : confirmed
        ? "Thank you — RestPilot Premium is active."
        : "Your App Store purchase is awaiting confirmation. Try Restore purchases in a minute before buying again.";
  return { status, message };
}
