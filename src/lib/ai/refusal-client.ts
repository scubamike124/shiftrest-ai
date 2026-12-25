// Client side of AI refusals: read a refused response, and tell the user the
// TRUE reason. One helper for every AI surface (Companion, Pilot, Coach, swap,
// dashboard cards, voice commands) so the copy cannot drift apart again.
//
// The reason comes from the server's `code` (src/lib/ai/refusal.ts), never from
// the HTTP status alone: a provider rate limit and a per-minute pause are not
// the user's allowance and never get an upgrade prompt.

import { toast } from "sonner";
import { isNativeApp } from "@/lib/native-app";
import { iapAvailable } from "@/lib/entitlements/iap-bridge";
import { accessEndedBody, type NoAccessReason } from "@/lib/entitlements/access-copy";
import { offerFreeAccess, openPlans } from "@/lib/entitlements/plan-navigation";
import { describeAIRefusal, type AIRefusal } from "./refusal";

export type { AIRefusal } from "./refusal";

const surface = () => ({ native: isNativeApp(), appSells: iapAvailable() });

/** Read a non-OK AI response. Consumes the body. */
export async function readAIRefusal(resp: Response): Promise<AIRefusal> {
  const body = await resp.json().catch(() => null);
  return describeAIRefusal(resp.status, body, {
    ...surface(),
    retryAfterHeader: resp.headers.get("retry-after"),
  });
}

/** The refusal the server would give an account without access, for a tap that can know it beforehand. */
export const noAccessRefusal = (reason: NoAccessReason): AIRefusal =>
  describeAIRefusal(403, accessEndedBody({ reason }), surface());

/**
 * Same as readAIRefusal + aiRefusalText for a caller that has already parsed
 * the JSON body (voice brief / TTS), so a rate limit never shows as the raw
 * "rate_limited" string.
 */
export function aiRefusalTextFromBody(
  status: number,
  body: unknown,
  fallback: string,
  retryAfterHeader?: string | null,
): string {
  return aiRefusalText(
    describeAIRefusal(status, body, { ...surface(), retryAfterHeader }),
    fallback,
  );
}

/** The one-line text for places that show an error string instead of a toast. */
export function aiRefusalText(refusal: AIRefusal, fallback: string): string {
  if (refusal.kind === "other") return refusal.serverMessage || fallback;
  return refusal.description ? `${refusal.title} ${refusal.description}` : refusal.title;
}

/**
 * Show the refusal as a toast, with one way on where there is one: start the
 * free 24 hours, or see the plans. In the app the plans appear only when that
 * build sells Premium through Apple (App Store Guideline 3.1.1).
 */
export function toastAIRefusal(refusal: AIRefusal, fallback: string): void {
  if (refusal.kind === "other") {
    toast.error(refusal.serverMessage || fallback);
    return;
  }
  const action = refusal.offerFreeAccess
    ? { label: "Start", onClick: offerFreeAccess }
    : refusal.offerUpgrade && (!isNativeApp() || iapAvailable())
      ? { label: "See plans", onClick: openPlans }
      : undefined;
  toast.error(refusal.title, {
    description: refusal.description ?? undefined,
    ...(action && { action }),
  });
}
