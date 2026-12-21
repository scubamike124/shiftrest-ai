// Native return flow for password recovery (RestPilot iOS shell).
//
// The reset email keeps its normal https link:
//   https://restpilotai.com/auth/callback?token_hash=...&type=recovery&next=...
// In a desktop/Android browser, or inside the app, that link works exactly as before.
// On an iPhone/iPad browser the callback page offers a button that opens the installed
// app through a private-use URL scheme (RFC 8252 section 7.1: reverse-domain name):
//   com.restpilotai.app://auth/recovery?token_hash=...&type=recovery
// The app's `appUrlOpen` handler (below) validates that URL against a strict allow-list and
// then loads the ordinary /auth/callback route inside the app's own web view, so the token
// is verified and the new password is set in the app, not in Safari.
//
// No imports on purpose: tests load this file directly with `node --experimental-strip-types`.
// Never log a URL or token from this module.

export const APP_URL_SCHEME = "com.restpilotai.app";
const RECOVERY_PREFIX = `${APP_URL_SCHEME}://auth/recovery?`;
// Supabase token hashes are hex (optionally "pkce_" prefixed); allow URL-safe characters only.
const TOKEN_RE = /^[A-Za-z0-9_-]{16,256}$/;
const SHELL_UA_RE = /\bRestPilotApp\/\d/;

/** True inside the RestPilot iOS shell (user agent suffix set in capacitor.config.json). */
export function isRestPilotShell(userAgent: string | undefined | null): boolean {
  return typeof userAgent === "string" && SHELL_UA_RE.test(userAgent);
}

/** iPhone/iPad/iPod browsers, including iPadOS "desktop" Safari. */
export function isIosBrowser(
  userAgent: string | undefined | null,
  platform?: string | null,
  maxTouchPoints?: number | null,
): boolean {
  const ua = userAgent ?? "";
  if (/\b(iPhone|iPad|iPod)\b/.test(ua)) return true;
  return platform === "MacIntel" && (maxTouchPoints ?? 0) > 1;
}

export function isValidRecoveryToken(token: unknown): token is string {
  return typeof token === "string" && TOKEN_RE.test(token);
}

/** The URL the landing page opens to hand a recovery link to the app. Null for a malformed token. */
export function buildAppRecoveryUrl(tokenHash: string): string | null {
  if (!isValidRecoveryToken(tokenHash)) return null;
  return `${RECOVERY_PREFIX}token_hash=${encodeURIComponent(tokenHash)}&type=recovery`;
}

/**
 * Strict parser for a URL delivered to the app. Accepts exactly
 * `com.restpilotai.app://auth/recovery?token_hash=<token>&type=recovery`.
 * Anything else (other scheme, host, path, extra or repeated parameters, fragment,
 * credentials, port, whitespace) returns null and is ignored.
 */
export function parseAppRecoveryUrl(raw: unknown): { tokenHash: string } | null {
  if (typeof raw !== "string" || raw.length > 600 || !raw.startsWith(RECOVERY_PREFIX)) return null;
  const query = raw.slice(RECOVERY_PREFIX.length);
  if (/[#\s]/.test(query)) return null;
  const params = new URLSearchParams(query);
  const keys = [...params.keys()];
  if (keys.length !== 2 || !keys.includes("token_hash") || !keys.includes("type")) return null;
  if (params.get("type") !== "recovery") return null;
  const tokenHash = params.get("token_hash");
  return isValidRecoveryToken(tokenHash) ? { tokenHash } : null;
}

/**
 * Same-origin path loaded in the web view for a validated token. It is built from the token
 * only: no caller-supplied host, `next` or other parameter can reach it.
 */
export function recoveryLandingPath(tokenHash: string): string {
  if (!isValidRecoveryToken(tokenHash)) throw new Error("invalid recovery token");
  const params = new URLSearchParams({
    token_hash: tokenHash,
    type: "recovery",
    next: "/reset-password?fromRecovery=1",
  });
  return `/auth/callback?${params.toString()}`;
}

/** Shown so a person who opened someone else's link can tell it is not their account. */
export function maskEmail(email: string | null | undefined): string | null {
  const [local, domain] = (email ?? "").split("@");
  return local && domain ? `${local[0]}***@${domain}` : null;
}

/**
 * What /auth/callback does with a recovery link before touching the session:
 *  - "confirm":  inside the app. A link can arrive from any app or page via the URL scheme, so
 *                nothing is verified (no session is created or replaced) until the person taps
 *                Continue; Cancel leaves everything untouched (login-CSRF guard).
 *  - "open-app": iPhone/iPad browser. Offer the app or the web page; verify only on a tap.
 *  - "verify":   every other browser. Unchanged website behaviour.
 */
export function recoveryEntry(env: {
  userAgent?: string | null;
  platform?: string | null;
  maxTouchPoints?: number | null;
}): "confirm" | "open-app" | "verify" {
  if (isRestPilotShell(env.userAgent)) return "confirm";
  if (isIosBrowser(env.userAgent, env.platform, env.maxTouchPoints)) return "open-app";
  return "verify";
}

/**
 * Runs only after the person tapped Continue. An existing signed-in session is dropped (this
 * device only) strictly before the recovery token is verified, never silently replaced by it.
 */
export async function continueRecovery<T>(deps: {
  hasSession: () => Promise<boolean>;
  signOutLocal: () => Promise<unknown>;
  verify: () => Promise<T>;
}): Promise<T> {
  if (await deps.hasSession()) await deps.signOutLocal();
  return deps.verify();
}

type Listener = { remove?: () => unknown } | undefined;
type AppPlugin = {
  addListener: (event: string, cb: (e: { url?: unknown }) => void) => Promise<Listener> | Listener;
};
type NativeWindow = {
  navigator?: { userAgent?: string };
  location: { assign: (url: string) => void };
  Capacitor?: { Plugins?: { App?: AppPlugin } };
};

/**
 * Registers the `appUrlOpen` handler. A no-op outside the RestPilot shell, so the website is
 * unaffected. Returns a cleanup function. Capacitor retains a cold-launch URL until the first
 * listener attaches and delivers it once. `getLaunchUrl` is deliberately not used: it keeps
 * returning the same URL after the page reloads, which would re-submit a consumed token.
 */
export function installAppUrlListener(win: NativeWindow): () => void {
  if (!isRestPilotShell(win.navigator?.userAgent)) return () => {};
  const app = win.Capacitor?.Plugins?.App;
  if (!app || typeof app.addListener !== "function") return () => {};

  let lastToken = "";
  const handle = (raw: unknown) => {
    const parsed = parseAppRecoveryUrl(raw);
    if (!parsed || parsed.tokenHash === lastToken) return;
    lastToken = parsed.tokenHash;
    win.location.assign(recoveryLandingPath(parsed.tokenHash));
  };

  let registered: Listener;
  let disposed = false;
  Promise.resolve(app.addListener("appUrlOpen", (event) => handle(event?.url)))
    .then((l) => {
      if (disposed) void l?.remove?.();
      else registered = l;
    })
    .catch(() => {});

  return () => {
    disposed = true;
    void registered?.remove?.();
  };
}
