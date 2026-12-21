// Sign-up regression tests (run with `bun test tests/signup-flow.test.ts`; offline, no new deps).
// Covers the logic behind "a new customer could not create an account in the iPhone app".
import { resendSecondsLeft } from "../src/lib/auth/signup-decisions";
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import {
  PENDING_ACCEPTANCE_KEY,
  RESEND_COOLDOWN_S,
  classifySignUp,
  clearPendingAcceptance,
  friendlyAuthError,
  isValidOtp,
  normalizeEmail,
  normalizeOtp,
  parseAuthMode,
  readPendingAcceptance,
  rememberPendingAcceptance,
  scrubCredentialParams,
  shouldPauseAfterSignupConfirm,
} from "../src/lib/auth/signup-flow.ts";
import {
  referrerPolicyFor,
  shouldBypassAuthCache,
  stripQuery,
} from "../src/lib/auth/url-privacy.ts";

const read = (p: string) => readFileSync(new URL("../" + p, import.meta.url), "utf8");

// The exact user agent the Capacitor shell sends (ios-app/capacitor.config.json appendUserAgent).
const SHELL_UA =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 RestPilotWebOAuth/1 RestPilotApp/1.0.0";
const SAFARI_UA =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1";

function memoryStorage() {
  const m = new Map<string, string>();
  return {
    getItem: (k: string) => m.get(k) ?? null,
    setItem: (k: string, v: string) => void m.set(k, v),
    removeItem: (k: string) => void m.delete(k),
  };
}

describe("classifySignUp", () => {
  test("a session means email auto-confirm is on: signed in", () => {
    expect(classifySignUp({ user: { identities: [{}] }, session: { access_token: "t" } })).toBe(
      "signed_in",
    );
  });
  test("no session and a fresh identity: confirmation email was sent", () => {
    expect(classifySignUp({ user: { identities: [{ id: "1" }] }, session: null })).toBe(
      "confirm_email",
    );
  });
  test("no session and zero identities: Supabase's already-registered answer, no email sent", () => {
    expect(classifySignUp({ user: { identities: [] }, session: null })).toBe("already_registered");
  });
  test("missing data never reports success it cannot prove", () => {
    expect(classifySignUp(null)).toBe("confirm_email");
    expect(classifySignUp(undefined)).toBe("confirm_email");
    expect(classifySignUp({ user: null, session: null })).toBe("confirm_email");
  });
});

describe("friendlyAuthError", () => {
  const cases: [unknown, string][] = [
    [{ code: "user_already_exists", message: "User already registered" }, "already_registered"],
    [{ message: "User already registered" }, "already_registered"],
    [{ code: "email_not_confirmed", message: "Email not confirmed" }, "email_not_confirmed"],
    [{ message: "Invalid login credentials" }, "invalid_credentials"],
    [
      { code: "weak_password", message: "Password should be at least 8 characters" },
      "weak_password",
    ],
    [{ code: "over_email_send_rate_limit", message: "email rate limit exceeded" }, "rate_limited"],
    [{ status: 429, message: "x" }, "rate_limited"],
    [
      { code: "signup_disabled", message: "Signups not allowed for this instance" },
      "signups_disabled",
    ],
    [{ message: "Error sending confirmation email", status: 500 }, "email_send_failed"],
    [{ message: "Database error saving new user", status: 500 }, "email_send_failed"],
    [new TypeError("Load failed"), "network"],
    [new TypeError("Failed to fetch"), "network"],
  ];
  for (const [err, kind] of cases) {
    test(`${JSON.stringify((err as Error).message ?? err)} -> ${kind}`, () => {
      const f = friendlyAuthError(err, "fallback");
      expect(f.kind).toBe(kind);
      expect(f.message.length).toBeGreaterThan(10);
      expect(f.message).not.toMatch(/AuthApiError|stack|undefined/);
    });
  }
  test("weak password keeps the server's reason", () => {
    expect(
      friendlyAuthError(
        { code: "weak_password", message: "Password should be at least 8 characters" },
        "f",
      ).message,
    ).toContain("at least 8 characters");
  });
  test("an unknown error keeps its own message, else the fallback", () => {
    expect(friendlyAuthError({ message: 'Email address "x" is invalid' }, "f").message).toContain(
      "invalid",
    );
    expect(friendlyAuthError({}, "fallback").message).toBe("fallback");
  });
  test("code-entry errors are about the code, not the form", () => {
    expect(
      friendlyAuthError(
        { code: "otp_expired", message: "Token has expired or is invalid" },
        "f",
        "code",
      ).kind,
    ).toBe("invalid_code");
    expect(
      friendlyAuthError({ message: "Token has expired or is invalid" }, "f", "code").kind,
    ).toBe("invalid_code");
    expect(friendlyAuthError({ message: "Email address is invalid" }, "f").kind).toBe("other");
  });
});

describe("input helpers", () => {
  test("normalizeEmail trims and lower-cases what the iOS keyboard produces", () => {
    expect(normalizeEmail("  Jane.Doe@Example.COM ")).toBe("jane.doe@example.com");
  });
  test("normalizeOtp keeps digits only (pasted '123 456', autofill, stray spaces)", () => {
    expect(normalizeOtp(" 123 456 ")).toBe("123456");
    expect(normalizeOtp("12a3-456")).toBe("123456");
    expect(normalizeOtp("1".repeat(20))).toHaveLength(10);
  });
  test("isValidOtp accepts 6-10 digits only", () => {
    expect(isValidOtp("123456")).toBe(true);
    expect(isValidOtp("12345")).toBe(false);
    expect(isValidOtp("12345678901")).toBe(false);
    expect(isValidOtp("12345a")).toBe(false);
  });
  test("parseAuthMode only trusts the two known modes", () => {
    expect(parseAuthMode("signup")).toBe("signup");
    expect(parseAuthMode("signin")).toBe("signin");
    expect(parseAuthMode("admin")).toBeUndefined();
    expect(parseAuthMode(undefined)).toBeUndefined();
  });
});

describe("sign-up confirmation screen", () => {
  test("only an iPhone/iPad signup confirmation pauses on the 'email confirmed' screen", () => {
    expect(shouldPauseAfterSignupConfirm("signup", SAFARI_UA)).toBe(true);
    expect(shouldPauseAfterSignupConfirm("signup", SHELL_UA)).toBe(true);
    expect(
      shouldPauseAfterSignupConfirm("signup", "Mozilla/5.0 (Windows NT 10.0) Chrome/120"),
    ).toBe(false);
    expect(shouldPauseAfterSignupConfirm("recovery", SAFARI_UA)).toBe(false);
    expect(shouldPauseAfterSignupConfirm("magiclink", SAFARI_UA)).toBe(false);
  });
});

describe("pending Terms acceptance survives email confirmation", () => {
  const docs = ["terms", "privacy"];
  test("remembered at sign-up, readable for the same user (case-insensitive), then cleared", () => {
    const s = memoryStorage();
    rememberPendingAcceptance(s, " Jane@Example.com ", docs, 1000);
    const p = readPendingAcceptance(s, "JANE@example.com", 2000);
    expect(p?.documents).toEqual(docs);
    expect(p?.source).toBe("signup");
    clearPendingAcceptance(s);
    expect(readPendingAcceptance(s, "jane@example.com", 2000)).toBeNull();
  });
  test("never recorded for a different account", () => {
    const s = memoryStorage();
    rememberPendingAcceptance(s, "a@example.com", docs, 1000);
    expect(readPendingAcceptance(s, "b@example.com", 2000)).toBeNull();
    expect(readPendingAcceptance(s, null, 2000)).toBeNull();
  });
  test("expires after 7 days", () => {
    const s = memoryStorage();
    rememberPendingAcceptance(s, "a@example.com", docs, 0);
    expect(readPendingAcceptance(s, "a@example.com", 6 * 86400_000)).not.toBeNull();
    expect(readPendingAcceptance(s, "a@example.com", 8 * 86400_000)).toBeNull();
  });
  test("garbage or unavailable storage is harmless", () => {
    const s = memoryStorage();
    s.setItem(PENDING_ACCEPTANCE_KEY, "{not json");
    expect(readPendingAcceptance(s, "a@example.com")).toBeNull();
    s.setItem(
      PENDING_ACCEPTANCE_KEY,
      JSON.stringify({ email: "a@example.com", documents: [1], at: 1 }),
    );
    expect(readPendingAcceptance(s, "a@example.com", 2)).toBeNull();
    const throwing = {
      getItem: () => {
        throw new Error("denied");
      },
      setItem: () => {
        throw new Error("denied");
      },
      removeItem: () => {
        throw new Error("denied");
      },
    };
    expect(() => rememberPendingAcceptance(throwing, "a@example.com", docs)).not.toThrow();
    expect(readPendingAcceptance(throwing, "a@example.com")).toBeNull();
    expect(() => clearPendingAcceptance(throwing)).not.toThrow();
    expect(readPendingAcceptance(null, "a@example.com")).toBeNull();
  });
});

describe("the /auth page keeps the fixes wired in", () => {
  const auth = read("src/routes/auth.tsx");
  test("the submit button is never disabled just because the Terms box is unticked", () => {
    const submit = auth.slice(auth.indexOf('type="submit"'));
    expect(submit.slice(0, 200)).not.toMatch(/!accepted/);
    expect(auth).not.toMatch(/disabled=\{[^}]*!accepted/);
    // ...and the handler explains what is missing, inline.
    expect(auth).toMatch(/if \(mode === "signup" && !accepted\)[\s\S]{0,300}setFormError/);
  });
  test("errors and confirmations render inline (role=alert/status), not only as toasts", () => {
    expect(auth).toMatch(/role="alert"/);
    expect(auth).toMatch(/role="status"/);
  });
  test("a successful sign-up always moves the screen on", () => {
    expect(auth).toMatch(/classifySignUp\(data\)/);
    expect(auth).toMatch(/goToVerify\(/);
    expect(auth).toMatch(/verifyOtp\(\{[\s\S]{0,120}type: "signup"/);
    expect(auth).toMatch(/auth\.resend\(\{[\s\S]{0,80}type: "signup"/);
  });
  test("Google/Apple visibility is still decided only by visibleOAuthProviders (unchanged by the sign-up rewrite)", () => {
    expect(auth).toMatch(/visibleOAuthProviders\(\{[\s\S]{0,120}native: inNativeApp/);
    expect(auth).toMatch(/providers\.google && \(/);
    expect(auth).toMatch(/providers\.apple && \(/);
    expect(auth).toMatch(/onClick=\{\(\) => handleOAuth\("google"\)\}/);
    expect(auth).toMatch(/onClick=\{\(\) => handleOAuth\("apple"\)\}/);
    expect(auth).toMatch(/Continue with Google/);
  });
  test("returning from Mail catches up without unlocking Resend a fraction early", () => {
    const start = 100_000;
    const deadline = start + RESEND_COOLDOWN_S * 1000;
    expect(resendSecondsLeft(deadline, start)).toBe(RESEND_COOLDOWN_S);
    expect(resendSecondsLeft(deadline, deadline - 12_250)).toBe(13);
    expect(resendSecondsLeft(deadline, deadline - 1)).toBe(1);
    expect(resendSecondsLeft(deadline, deadline)).toBe(0);
    expect(resendSecondsLeft(deadline, deadline + 5_000)).toBe(0);
  });

  test("resend cooldown respects Supabase's 60 s email rate limit and starts right after sign-up", () => {
    expect(RESEND_COOLDOWN_S).toBeGreaterThanOrEqual(60);
    // the countdown starts as soon as the sign-up email is sent...
    expect(auth).toMatch(/setResendIn\(RESEND_COOLDOWN_S\);\s*goToVerify\(null\)/);
    // ...restarts after a manual resend, and the button is locked while it runs
    expect(auth).toMatch(
      /supabase\.auth\.resend[\s\S]{0,800}setResendIn\(resendDelayAfterResend\(RESEND_COOLDOWN_S\)\)/,
    );
    expect(auth).toMatch(/disabled=\{loading \|\| resendIn > 0\}/);
    expect(auth).not.toMatch(/const RESEND_COOLDOWN_S/);
  });
  test("Forgot Password surfaces a rejected request instead of claiming a link was sent", () => {
    expect(auth).toMatch(
      /const \{ error \} = await supabase\.auth\.resetPasswordForEmail[\s\S]{0,200}if \(error\) throw error/,
    );
  });
  test("the consent checkbox is described by its text", () => {
    expect(auth).toMatch(/aria-describedby="signup-consent-text"/);
    expect(auth).toMatch(/id="signup-consent-text"/);
  });
  test("?mode=signup opens the create-account form and the CTAs ask for it", () => {
    expect(auth).toMatch(/mode: parseAuthMode\(search\.mode\)/);
    expect(auth).toMatch(/useState<AuthMode>\(search\.mode \?\? "signin"\)/);
    expect(read("src/components/site/SiteHeader.tsx")).toMatch(/search=\{\{ mode: "signup" \}\}/);
    expect(read("src/routes/index.tsx")).toMatch(/search=\{ctaSearch\(ctaHref\) as never\}/);
  });
  test("terms acceptance is recorded after confirmation, not silently dropped", () => {
    expect(auth).toMatch(/rememberAcceptanceAtSignup\(/);
    expect(auth).toMatch(/flushPendingAcceptance\(/);
    expect(read("src/routes/auth.callback.tsx")).toMatch(/flushPendingAcceptance\(/);
  });
  test("the confirmation email shows the one-time code for in-app entry", () => {
    expect(read("src/lib/email-templates/signup.tsx")).toMatch(/\{token \? \(/);
    expect(read("src/routes/lovable/email/auth/webhook.ts")).toMatch(/token: data\.token/);
  });
  test("emailRedirectTo stays /auth/callback (as on main) for both sign-up and resend", () => {
    expect(
      auth.match(/emailRedirectTo: `\$\{window\.location\.origin\}\/auth\/callback`/g)?.length,
    ).toBe(2);
  });
});

describe("auth callback keeps BOTH the recovery app/browser choice and the signup confirmation", () => {
  const cb = read("src/routes/auth.callback.tsx");
  const verifyFn = cb.slice(cb.indexOf("async function verify("), cb.indexOf("function proceed()"));
  const effect = cb.slice(cb.indexOf("useEffect(() => {"), cb.indexOf("async function verify("));
  test("the token is consumed in exactly one place, and a recovery link is not consumed before a tap", () => {
    expect(cb.match(/verifyOtp\(/g)?.length).toBe(1);
    expect(verifyFn).toMatch(/verifyOtp\(/);
    // choose / confirm screens return before the effect ever calls verify()
    expect(effect.indexOf('setStatus("choose")')).toBeGreaterThan(-1);
    expect(effect.indexOf('setStatus("confirm")')).toBeGreaterThan(-1);
    expect(effect.indexOf('setStatus("choose")')).toBeLessThan(effect.indexOf("void verify("));
    expect(effect.indexOf('setStatus("confirm")')).toBeLessThan(effect.indexOf("void verify("));
    expect(cb).toMatch(/recoveryEntry\(window\.navigator\)/);
    expect(cb).toMatch(/buildAppRecoveryUrl\(tokenHash\)/);
  });
  test("signup confirmation records the Terms acceptance, then shows 'Email confirmed' on iPhone/iPad", () => {
    const flush = verifyFn.indexOf("flushPendingAcceptance(confirmedEmail)");
    const pause = verifyFn.indexOf("shouldPauseAfterSignupConfirm(rawType");
    const goDash = verifyFn.indexOf("navigate(");
    expect(flush).toBeGreaterThan(verifyFn.indexOf("verifyOtp("));
    expect(pause).toBeGreaterThan(flush);
    expect(goDash).toBeGreaterThan(pause);
    expect(cb).toMatch(/setStatus\("confirmed"\)/);
    expect(cb).toMatch(/Continue on the web/);
  });
  test("only signup confirmations pause: recovery still goes to /reset-password", () => {
    expect(shouldPauseAfterSignupConfirm("recovery", SAFARI_UA)).toBe(false);
    expect(verifyFn).toMatch(/to: "\/reset-password"/);
  });
});

describe("credentials never stay in, or get copied from, an /auth URL", () => {
  test("scrubCredentialParams drops password and email, keeps other params, ignores clean URLs", () => {
    expect(scrubCredentialParams("?email=a%40example.test&password=not-real")).toBe("");
    expect(scrubCredentialParams("?mode=signup&email=a%40example.test&PASSWORD=not-real")).toBe(
      "?mode=signup",
    );
    expect(scrubCredentialParams("?return=%2Fdashboard")).toBeNull();
    expect(scrubCredentialParams("?email=a%40example.test")).toBeNull();
    expect(scrubCredentialParams("")).toBeNull();
  });
  test("auth.tsx scrubs credentials from the URL on load", () => {
    const auth = read("src/routes/auth.tsx");
    expect(auth).toMatch(/scrubCredentialParams\(window\.location\.search\)/);
    expect(auth).toMatch(/window\.history\.replaceState\(/);
  });
  test("auth pages send no Referer (case-insensitive, trailing slash, not look-alikes)", () => {
    for (const p of [
      "/auth",
      "/auth/",
      "/auth/callback",
      "/AUTH",
      "/Auth/Callback",
      "/reset-password",
      "/reset-password/",
      "/RESET-PASSWORD",
    ]) {
      expect(referrerPolicyFor(p)).toBe("no-referrer");
    }
    for (const p of [
      "/",
      "/authentic",
      "/authors",
      "/dashboard",
      "/reset-passwords",
      "/api/auth",
    ]) {
      expect(referrerPolicyFor(p)).toBe("strict-origin-when-cross-origin");
    }
  });
  test("service worker bypasses /auth only when the query carries email or password", () => {
    expect(shouldBypassAuthCache("/auth", "?email=a%40example.test&password=not-real")).toBe(true);
    expect(shouldBypassAuthCache("/AUTH", "?Password=not-real")).toBe(true);
    expect(shouldBypassAuthCache("/auth", "?email=a%40example.test")).toBe(true);
    expect(shouldBypassAuthCache("/auth/callback", "?token_hash=x")).toBe(true);
    expect(shouldBypassAuthCache("/auth/", "")).toBe(true);
    expect(shouldBypassAuthCache("/auth", "")).toBe(false);
    expect(shouldBypassAuthCache("/auth", "?mode=signup")).toBe(false);
    expect(shouldBypassAuthCache("/authentic", "?password=x")).toBe(false);
    expect(shouldBypassAuthCache("/dashboard", "?email=x")).toBe(false);
  });
  test("stripQuery keeps origin and path only", () => {
    expect(
      stripQuery("https://restpilotai.com/auth?email=a%40example.test&password=not-real"),
    ).toBe("https://restpilotai.com/auth");
    expect(stripQuery("https://restpilotai.com/auth/callback?token_hash=x#frag")).toBe(
      "https://restpilotai.com/auth/callback",
    );
    expect(stripQuery("inline")).toBe("inline");
    expect(stripQuery(undefined)).toBe("undefined");
  });
  test("the wiring uses the shared helpers", () => {
    expect(read("src/start.ts")).toMatch(/referrerPolicyFor\(p\)/);
    expect(read("public/sw-src.ts")).toMatch(/shouldBypassAuthCache\(url\.pathname, url\.search\)/);
    const csp = read("src/routes/api/public/csp-report.ts");
    expect(csp).toMatch(/stripQuery\(legacy\["document-uri"\]\)/);
    expect(csp).toMatch(/stripQuery\(first\.body\.documentURL\)/);
  });
});
