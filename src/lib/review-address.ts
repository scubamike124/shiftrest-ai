/**
 * The two sign-ins of Apple's App Review (reviewer-account.server.ts, docs/reviewer-account.md).
 * The same two addresses are written in docs/storekit/2026-12-25-reviewer-account.sql.
 */
export const REVIEWER_EMAIL = "app-review@amberoneai.com";
/** An account whose 24 free hours are over. */
export const REVIEWER_AFTER_EMAIL = "app-review-after@amberoneai.com";

/**
 * The site sends these addresses no email: no reset link, no sign-in code, no confirmation of a new address. So nobody
 * can take a review account over by email.
 */
export function isReviewAddress(...emails: unknown[]): boolean {
  return emails.some((email) => {
    const e = typeof email === "string" ? email.trim().toLowerCase() : "";
    return e === REVIEWER_EMAIL || e === REVIEWER_AFTER_EMAIL;
  });
}
