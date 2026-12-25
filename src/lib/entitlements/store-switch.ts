/**
 * Does RestPilot sell Premium in the iPhone app? Yes, unless the server setting IAP_ENABLED is exactly "false".
 * It is an off switch, not something to set up. Switching it off while Apple subscribers exist hides the Premium they
 * pay for, so use it only in an emergency.
 */
export function appSellsPremium(env: Record<string, string | undefined> = process.env): boolean {
  return env.IAP_ENABLED !== "false";
}
