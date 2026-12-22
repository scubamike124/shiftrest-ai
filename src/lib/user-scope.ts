// Which account the app is currently running for. The offline cache guard sets it from the
// auth events and, on a change, drops per-account state held in module memory (the TTS
// allowance cool-down) and unscoped stored content, so one customer's state never carries
// over to the next on a shared device.
//
// Pure and dependency-free (plain `node` / `bun` tests load it).

let current: string | null | undefined;

/** The signed-in user id, or null when signed out / not known yet. */
export function currentUserScope(): string | null {
  return current ?? null;
}

/**
 * Record the account. Returns true when it CHANGED (a different account, a sign-out, or the
 * first value), so the caller can drop that account's in-memory and unscoped stored state.
 */
export function setUserScope(uid: string | null): boolean {
  if (uid === current) return false;
  current = uid;
  return true;
}
