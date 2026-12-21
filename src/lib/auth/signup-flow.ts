// Pure helpers for the /auth sign-up flow. No framework or Supabase imports, so
// they are unit-testable offline (tests/signup-flow.test.ts).
//
// Why this exists: a new customer in the iPhone app (WKWebView, UA token
// `RestPilotApp/…`) could not finish creating an account. The page only ever
// told them what happened through a bottom-anchored toast (hidden behind the iOS
// keyboard), disabled the submit button without saying why, never moved on after
// sign-up, and relied on an email link that opens in Safari rather than the app.

export type AuthMode = "signin" | "signup";

export function parseAuthMode(raw: unknown): AuthMode | undefined {
  return raw === "signup" || raw === "signin" ? raw : undefined;
}

/** Trim and lower-case what the iOS keyboard / autofill hands us. */
export function normalizeEmail(raw: string): string {
  return raw.trim().toLowerCase();
}

/**
 * Seconds before "Resend email" is offered again. Supabase's default email `max_frequency` is
 * 60 s: resending sooner is rejected with over_email_send_rate_limit. The first email is sent by
 * the sign-up itself, so the same countdown starts right after it.
 */
export const RESEND_COOLDOWN_S = 60;

export type SignUpOutcome = "signed_in" | "confirm_email" | "already_registered";

type SignUpData = {
  user?: { identities?: unknown[] | null } | null;
  session?: unknown | null;
} | null;

/**
 * What a successful `supabase.auth.signUp` call means for the screen:
 * - a session came back  -> email auto-confirm is on, the user is signed in;
 * - no session, and the user has NO identities -> Supabase's anti-enumeration
 *   answer for an email that is already registered (no email is sent);
 * - otherwise -> confirmation email sent, the user has to confirm it.
 */
export function classifySignUp(data: SignUpData | undefined): SignUpOutcome {
  if (data?.session) return "signed_in";
  const identities = data?.user?.identities;
  if (Array.isArray(identities) && identities.length === 0) return "already_registered";
  return "confirm_email";
}

export type AuthErrorKind =
  | "already_registered"
  | "email_not_confirmed"
  | "invalid_credentials"
  | "weak_password"
  | "rate_limited"
  | "email_send_failed"
  | "timeout"
  | "signups_disabled"
  | "invalid_code"
  | "network"
  | "other";

/** Which screen action failed: copy about the email must match what the customer just did. */
export type AuthErrorContext = "form" | "code" | "resend" | "recovery";

/** Copy for "Supabase / our sender could not send the email", per action. */
export function emailSendFailedMessage(context: AuthErrorContext): string {
  if (context === "resend")
    return "We couldn't send the email. Wait a minute, then tap Resend once.";
  if (context === "recovery") return "We couldn't send the reset email. Try again in a minute.";
  return "We couldn't send your confirmation email just now. Nothing was lost: wait a minute and tap Create Account again, or switch to Sign in if you already have an account. If it keeps happening, contact support@restpilotai.com.";
}

export type FriendlyAuthError = { kind: AuthErrorKind; message: string };

function field(err: unknown, key: "message" | "code"): string {
  if (err && typeof err === "object" && key in err) {
    const v = (err as Record<string, unknown>)[key];
    if (typeof v === "string") return v;
  }
  return "";
}

/** Turn a Supabase auth error into a sentence a customer can act on. */
export function friendlyAuthError(
  err: unknown,
  fallback: string,
  context: AuthErrorContext = "form",
): FriendlyAuthError {
  const code = field(err, "code").toLowerCase();
  const raw = field(err, "message");
  const msg = raw.toLowerCase();
  const status =
    err && typeof err === "object" && typeof (err as { status?: unknown }).status === "number"
      ? ((err as { status: number }).status as number)
      : 0;

  if (code === "user_already_exists" || msg.includes("already registered")) {
    return {
      kind: "already_registered",
      message:
        "An account with this email already exists. Sign in instead, or reset your password.",
    };
  }
  if (code === "email_not_confirmed" || msg.includes("email not confirmed")) {
    return {
      kind: "email_not_confirmed",
      message: "Your email isn't confirmed yet. Enter the code from your email, or resend it.",
    };
  }
  if (code === "invalid_credentials" || msg.includes("invalid login credentials")) {
    return {
      kind: "invalid_credentials",
      message:
        "That email and password don't match. If you just signed up, confirm your email first; otherwise use Forgot Password.",
    };
  }
  if (code === "weak_password" || msg.includes("password should") || msg.includes("weak")) {
    return {
      kind: "weak_password",
      message: raw
        ? `${raw.replace(/\.?$/, ".")} Please choose a longer, less common password.`
        : "That password is too weak. Please choose a longer, less common password.",
    };
  }
  if (
    code === "over_email_send_rate_limit" ||
    code === "over_request_rate_limit" ||
    status === 429 ||
    msg.includes("rate limit") ||
    msg.includes("too many")
  ) {
    return {
      kind: "rate_limited",
      message: "Too many attempts. Please wait a minute and try again.",
    };
  }
  if (code === "signup_disabled" || msg.includes("signups not allowed")) {
    return {
      kind: "signups_disabled",
      message: "New sign-ups are paused right now. Please try again later or contact support.",
    };
  }
  // Our own bounded wait (src/lib/auth/auth-timeout.ts) ran out: we cannot tell whether the
  // email was sent, so say so and offer exactly one manual next step.
  if (code === "client_timeout") {
    return {
      kind: "timeout",
      message:
        context === "resend"
          ? "This is taking longer than expected, so we can't tell whether the email was sent. Check your inbox and spam, and wait a minute before tapping Resend again."
          : "This is taking longer than expected, so we can't tell whether your email was sent. Check your inbox and spam, then tap Resend email once. If you already confirmed, tap Sign in.",
    };
  }
  // Supabase Auth could not hand the email to our sender (hook timed out, rejected or errored).
  if (
    code === "hook_timeout" ||
    code === "hook_timeout_after_retry" ||
    code === "hook_failed" ||
    msg.includes("failed to reach hook") ||
    msg.includes("error running hook")
  ) {
    return {
      kind: "email_send_failed",
      message: emailSendFailedMessage(context),
    };
  }
  if (
    msg.includes("error sending confirmation email") ||
    msg.includes("error sending") ||
    msg.includes("database error saving new user") ||
    code === "unexpected_failure" ||
    status >= 500
  ) {
    return {
      kind: "email_send_failed",
      message:
        "We couldn't finish creating your account just now. Please try again in a minute; if it keeps happening, contact support@restpilotai.com.",
    };
  }
  if (code === "otp_expired" || (context === "code" && msg.includes("expired"))) {
    return {
      kind: "invalid_code",
      message: "That code has expired or was already used. Tap Resend to get a new one.",
    };
  }
  if (
    context === "code" &&
    (msg.includes("otp") || msg.includes("token") || msg.includes("invalid"))
  ) {
    return {
      kind: "invalid_code",
      message: "That code isn't right. Check the email and try again.",
    };
  }
  if (
    msg.includes("failed to fetch") ||
    msg.includes("load failed") ||
    msg.includes("networkerror") ||
    msg.includes("network request failed")
  ) {
    return {
      kind: "network",
      message: "We couldn't reach RestPilot. Check your connection and try again.",
    };
  }
  return { kind: "other", message: raw || fallback };
}

/**
 * A native GET submit of the sign-in form (before hydration, or with JS off) puts the
 * credentials in the address bar: /auth?email=...&password=.... Returns the query string to
 * show instead (e.g. "" or "?mode=signup"), or null when no `password` param is present and
 * the URL should be left alone. Callers apply it with history.replaceState.
 */
export function scrubCredentialParams(search: string): string | null {
  const params = new URLSearchParams(search);
  const names = [...params.keys()];
  if (!names.some((k) => k.toLowerCase() === "password")) return null;
  for (const k of names) {
    const lower = k.toLowerCase();
    if (lower === "password" || lower === "email") params.delete(k);
  }
  const rest = params.toString();
  return rest ? `?${rest}` : "";
}

/** Digits only: iOS "From Messages/Mail" autofill and pasted codes carry spaces. */
export function normalizeOtp(raw: string): string {
  return raw.replace(/\D/g, "").slice(0, 10);
}

/** Supabase email OTPs are 6 digits by default and configurable up to 10. */
export function isValidOtp(code: string): boolean {
  return /^\d{6,10}$/.test(code);
}

/**
 * After a signup confirmation link verifies, iPhone/iPad visitors get a short "email confirmed"
 * screen (the link usually opened in Safari while the customer is signing up in the app);
 * everyone else continues straight to the dashboard as before.
 */
export function shouldPauseAfterSignupConfirm(
  type: string | null | undefined,
  ua: string | null | undefined,
): boolean {
  return type === "signup" && typeof ua === "string" && /\b(iPhone|iPad|iPod)\b/.test(ua);
}

/**
 * Which "send me a new link" action the /auth/callback error screen offers for a failed link of
 * this type. A sign-up confirmation is re-sent as a sign-up email, a password-reset link as a
 * reset email. Any other type (magic link, invite, email change) or a link with no type gets no
 * button: a sign-up resend would send the wrong email.
 */
export function linkErrorAction(
  type: string | null | undefined,
): "resend-signup" | "reset-password" | null {
  if (type === "signup" || type === "email") return "resend-signup";
  if (type === "recovery") return "reset-password";
  return null;
}

// ---- Terms acceptance that survives the email-confirmation round trip -------------------------
// With email confirmation on, there is no session at sign-up time, so the old code's
// `if (data.session)` never recorded the consent the customer ticked. Remember it and record
// it the first time the confirmed user has a session (code entry, email link, or sign-in).

export const PENDING_ACCEPTANCE_KEY = "rp.pendingAcceptance.v1";
const PENDING_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

export type PendingAcceptance = {
  email: string;
  documents: string[];
  source: "signup";
  at: number;
};

type KV = Pick<Storage, "getItem" | "setItem" | "removeItem">;

export function rememberPendingAcceptance(
  storage: KV | null | undefined,
  email: string,
  documents: string[],
  now: number = Date.now(),
): void {
  try {
    const value: PendingAcceptance = {
      email: normalizeEmail(email),
      documents,
      source: "signup",
      at: now,
    };
    storage?.setItem(PENDING_ACCEPTANCE_KEY, JSON.stringify(value));
  } catch {
    /* storage can be unavailable (private mode); consent is then recorded on the next screen */
  }
}

/** The remembered acceptance for this user, or null (also when it is stale or for someone else). */
export function readPendingAcceptance(
  storage: KV | null | undefined,
  userEmail: string | null | undefined,
  now: number = Date.now(),
): PendingAcceptance | null {
  try {
    const raw = storage?.getItem(PENDING_ACCEPTANCE_KEY);
    if (!raw) return null;
    const v = JSON.parse(raw) as Partial<PendingAcceptance>;
    if (
      !v ||
      typeof v.email !== "string" ||
      !Array.isArray(v.documents) ||
      !v.documents.every((d) => typeof d === "string") ||
      typeof v.at !== "number"
    ) {
      return null;
    }
    if (now - v.at > PENDING_MAX_AGE_MS) return null;
    if (!userEmail || normalizeEmail(userEmail) !== v.email) return null;
    return { email: v.email, documents: v.documents, source: "signup", at: v.at };
  } catch {
    return null;
  }
}

export function clearPendingAcceptance(storage: KV | null | undefined): void {
  try {
    storage?.removeItem(PENDING_ACCEPTANCE_KEY);
  } catch {
    /* ignore */
  }
}
