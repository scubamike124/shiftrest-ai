// Pure decisions for the sign-up screen, extracted so they can be unit-tested offline.
import type { AuthErrorKind, AuthMode } from "./signup-flow";

/** Where the screen goes after an auth call failed. */
export type FailureStep =
  | "verify_with_message"
  | "signin_with_notice"
  | "verify_after_timeout"
  | "inline_error";

export function nextStepAfterFailure(kind: AuthErrorKind, mode: AuthMode): FailureStep {
  if (kind === "email_not_confirmed") return "verify_with_message";
  if (kind === "already_registered") return "signin_with_notice";
  // A timed-out SIGN-UP may still have created the account and queued the email.
  if (kind === "timeout" && mode === "signup") return "verify_after_timeout";
  return "inline_error";
}

/**
 * Seconds until Resend unlocks after a sign-up timed out. The request was unfinished, so the
 * email may still be sent late: the full cooldown starts when the timeout fires, not when the
 * request started, so a resend cannot land inside Supabase's 60 s email interval.
 */
export function resendDelayAfterTimeout(cooldownS: number): number {
  return cooldownS;
}

/** After a manual Resend the button always locks for the full cooldown, success or failure. */
export function resendDelayAfterResend(cooldownS: number): number {
  return cooldownS;
}

/** iOS may suspend timers while Mail is open. Count elapsed time, never timer callbacks. */
export function resendSecondsLeft(deadlineMs: number, nowMs = Date.now()): number {
  return Math.max(0, Math.ceil((deadlineMs - nowMs) / 1000));
}

export const RESEND_SENT_NOTICE =
  "If an account exists for that address, a new email is on the way. Check your inbox and spam folder.";

/**
 * Lets a slow async request report back only while the screen it was started from is still the
 * one showing. `begin()` starts a request and supersedes any earlier one; `invalidate()` (call it
 * when the customer switches mode or screen) supersedes the request in flight; a late response
 * checks `isCurrent(id)` and is ignored when it is not.
 */
export function createRequestGate() {
  let latest = 0;
  return {
    begin: () => ++latest,
    invalidate: () => {
      latest += 1;
    },
    isCurrent: (id: number) => id === latest,
  };
}
