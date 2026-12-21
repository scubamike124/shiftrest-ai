import { recordAcceptanceFn } from "@/lib/legal/consent.functions";
import {
  clearPendingAcceptance,
  readPendingAcceptance,
  rememberPendingAcceptance,
} from "@/lib/auth/signup-flow";

function storage(): Storage | null {
  try {
    return typeof window === "undefined" ? null : window.localStorage;
  } catch {
    return null;
  }
}

/**
 * Record the Terms/Privacy acceptance the customer ticked at sign-up, now that they have a
 * session. Safe to call on every sign-in: it does nothing unless this exact user has a
 * remembered acceptance, and clears it only after the server confirmed the write.
 */
export async function flushPendingAcceptance(userEmail: string | null | undefined): Promise<void> {
  const s = storage();
  const pending = readPendingAcceptance(s, userEmail);
  if (!pending) return;
  try {
    await recordAcceptanceFn({ data: { documents: pending.documents, source: pending.source } });
    clearPendingAcceptance(s);
  } catch (err) {
    // Keep it for the next sign-in; never block the customer on a consent-log write.
    console.error("acceptance log failed", err);
  }
}

/** Remember the acceptance ticked at sign-up until the confirmed user has a session. */
export function rememberAcceptanceAtSignup(email: string, documents: string[]): void {
  rememberPendingAcceptance(storage(), email, documents);
}
