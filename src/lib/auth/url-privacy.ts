// Pure helpers that keep secrets carried in auth URLs (token_hash, or credentials from a native
// form GET: /auth?email=...&password=...) out of Referer headers, the service-worker cache and
// server logs. Shared by src/start.ts, public/sw-src.ts and src/routes/api/public/csp-report.ts,
// and unit-tested offline (tests/signup-flow.test.ts). No imports: the service worker bundles it.

/** True for /auth, /auth/*, /reset-password and /reset-password/* (case-insensitive; not /authentic). */
export function isAuthSensitivePath(pathname: string): boolean {
  const p = pathname.toLowerCase();
  return (
    p === "/auth" ||
    p.startsWith("/auth/") ||
    p === "/reset-password" ||
    p.startsWith("/reset-password/")
  );
}

export function referrerPolicyFor(
  pathname: string,
): "no-referrer" | "strict-origin-when-cross-origin" {
  return isAuthSensitivePath(pathname) ? "no-referrer" : "strict-origin-when-cross-origin";
}

/**
 * Service-worker bypass for auth pages (Workbox keys its page cache by the full URL, query included).
 * Everything under /auth/ always bypasses. /auth itself bypasses only when the query carries an
 * `email` or `password` key, so /auth?mode=signup and /auth keep the offline shell fallback.
 */
export function shouldBypassAuthCache(pathname: string, search: string): boolean {
  const p = pathname.toLowerCase();
  if (p.startsWith("/auth/")) return true;
  if (p !== "/auth") return false;
  for (const key of new URLSearchParams(search).keys()) {
    const k = key.toLowerCase();
    if (k === "email" || k === "password") return true;
  }
  return false;
}

/** Drops the query string and fragment from a reported URL before it is logged. */
export function stripQuery(u: unknown): string {
  return typeof u === "string" ? (u.split(/[?#]/)[0] ?? "") : String(u);
}
