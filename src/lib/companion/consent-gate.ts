// The AI-permission step in front of the microphone, as pure functions so the decisions are unit
// tested (tests/consent-gate.test.ts). Import-free on purpose: plain bun/node can load it.
//
// The mic only opens when the permission status is "granted" at the moment of the tap (iOS needs
// getUserMedia inside the tap gesture). When it is not, the tap is spent finding out, and the user
// must be told what happened and what to do, never left with a silent tap.

export type ConsentStatus = "unknown" | "granted" | "denied" | "signed_out";

export const CONSENT_TAP_AGAIN_MESSAGE = "Tap the mic again to start talking.";
export const CONSENT_DENIED_MESSAGE =
  "Voice needs your permission to use AI. Allow AI features to talk to your Companion.";
export const CONSENT_CHECK_FAILED_MESSAGE =
  "Couldn't check your AI permission. Check your connection and try again.";

export type ConsentTapOutcome =
  | { kind: "tap_again"; message: string } // status is now "granted": the next tap records
  | { kind: "denied"; message: string } // the user said no
  | { kind: "check_failed"; message: string }; // status could not be loaded: the mic stays closed

/**
 * What to do after `ensureAIConsent()` ran on a tap whose status was not "granted".
 * `allowed` is its result (true also for "unknown" and "signed_out", which it lets through to the
 * server), `statusAfter` is `getAIConsentState().status` re-read afterwards. Only "granted" may
 * lead to recording, and only on the next tap.
 */
export function consentTapOutcome(allowed: boolean, statusAfter: ConsentStatus): ConsentTapOutcome {
  if (!allowed || statusAfter === "denied") return { kind: "denied", message: CONSENT_DENIED_MESSAGE };
  if (statusAfter === "granted") return { kind: "tap_again", message: CONSENT_TAP_AGAIN_MESSAGE };
  return { kind: "check_failed", message: CONSENT_CHECK_FAILED_MESSAGE };
}

/** May the recorder open right now? Never unless the status is "granted". */
export function mayOpenMic(status: ConsentStatus): boolean {
  return status === "granted";
}

export const CONSENT_PRELOAD_RETRY_MS = 3000;

/**
 * Load the permission status when the page opens; if the load failed (status "unknown"), try once
 * more after a pause. Every later tap on the mic retries as well (ensureAIConsent reloads).
 */
export async function preloadConsent(
  load: () => Promise<{ status: ConsentStatus }>,
  wait: (ms: number) => Promise<void>,
  cancelled: () => boolean,
  retryMs: number = CONSENT_PRELOAD_RETRY_MS,
): Promise<ConsentStatus> {
  let s = (await load()).status;
  if (s === "unknown" && !cancelled()) {
    await wait(retryMs);
    if (!cancelled()) s = (await load()).status;
  }
  return s;
}
