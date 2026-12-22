// What Restore tells the user when the server step did not succeed. The wording
// follows the cause, so a tester or customer is not sent to support for a state
// the app can name (a server that is not switched on yet, a rate limit, an
// expired sign-in). No transaction or account data is ever part of a message.

export const RESTORE_NOT_AVAILABLE =
  "Restore isn’t available yet. Your plan is unchanged. Please try again later.";
export const RESTORE_RATE_LIMITED = "Too many attempts. Wait a minute, then tap Restore again.";
export const RESTORE_SIGN_IN_AGAIN = "Please sign in again, then tap Restore.";
export const RESTORE_UNVERIFIED =
  "We couldn’t verify this subscription for your RestPilot account. Contact support if you already subscribed.";

/** `status` is the HTTP status of /api/storekit, or null when the failure was not an HTTP answer. */
export function restoreFailureMessage(status: number | null): string {
  if (status === 404 || status === 503) return RESTORE_NOT_AVAILABLE;
  if (status === 429) return RESTORE_RATE_LIMITED;
  if (status === 401) return RESTORE_SIGN_IN_AGAIN;
  return RESTORE_UNVERIFIED;
}
