// One tap from a closed feature to the plans (or to starting the free 24 hours), and back again afterwards.
// Framework-free, so the refusal toast can use it. StoreEntitlementResync, mounted for signed-in people, does the work;
// without it (nobody listening) the plans open as a normal page.

export const OPEN_PLANS = "restpilot:open-plans";
export const OFFER_FREE_ACCESS = "restpilot:offer-free-access";

/** Session storage: the same place, kept while someone pays at Stripe. */
export const PLAN_RETURN_KEY = "restpilot_plan_return";

/** Where someone goes back to after buying: a page of this app, never the plans themselves or another site. */
export function planReturn(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length > 300 || !/^\/[A-Za-z0-9]/.test(value))
    return undefined;
  return /^\/(paywall|pricing|auth|api)\b/.test(value) ? undefined : value;
}

const here = (): string | undefined =>
  planReturn(window.location.pathname + window.location.search);
const heard = (name: string, from?: string): boolean =>
  !window.dispatchEvent(new CustomEvent(name, { cancelable: true, detail: { from } }));

export function openPlans(): void {
  const from = here();
  if (!heard(OPEN_PLANS, from))
    window.location.href = from ? `/paywall?from=${encodeURIComponent(from)}` : "/paywall";
}
export function offerFreeAccess(): void {
  if (!heard(OFFER_FREE_ACCESS)) window.location.href = "/dashboard";
}
