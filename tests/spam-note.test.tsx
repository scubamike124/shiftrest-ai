// The "check Spam / Junk" note on the verification screens (issue #107).
// Offline: server-renders the real component and the real routes. No browser, no network, no email.
//   bun test tests/spam-note.test.tsx
import { beforeAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { renderToString } from "react-dom/server";
import { createMemoryHistory, createRouter, RouterProvider } from "@tanstack/react-router";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { SpamNote } from "../src/components/auth/SpamNote";
import { createRequestGate } from "../src/lib/auth/signup-decisions";
import { pickNoteLocale, SPAM_NOTE } from "../src/lib/auth/spam-note";

process.env.VITE_SUPABASE_URL = "https://stub.invalid";
process.env.VITE_SUPABASE_PUBLISHABLE_KEY = "stub-key";
process.env.SUPABASE_URL = "https://stub.invalid";
process.env.SUPABASE_PUBLISHABLE_KEY = "stub-key";
(globalThis as unknown as { __BUILD_ID__: string }).__BUILD_ID__ = "test";

let routeTree: typeof import("../src/routeTree.gen").routeTree;
beforeAll(async () => {
  routeTree = (await import("../src/routeTree.gen")).routeTree;
});

async function renderRoute(url: string): Promise<string> {
  const router = createRouter({
    routeTree,
    history: createMemoryHistory({ initialEntries: [url] }),
  });
  await router.load();
  return renderToString(
    <QueryClientProvider client={new QueryClient()}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
}

const origError = console.error;
console.error = (...a: unknown[]) => {
  if (typeof a[0] === "string" && a[0].includes("`precedence` prop")) return;
  origError(...a);
};

const decode = (html: string) =>
  html
    .replace(/<[^>]+>/g, "")
    .replace(/&#x27;|&#39;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, "&");

const EN =
  "Can't find your code? Check your Spam or Junk folder. If the message is from RestPilot, mark it as Not Junk.";

describe("the note text", () => {
  test("English is exactly the owner-approved wording", () => {
    expect(SPAM_NOTE.en).toBe(EN);
  });
  test("Spanish (es-MX) mentions the same two folders and the sender, in Spanish", () => {
    const es = SPAM_NOTE["es-MX"];
    expect(es).toContain("¿No encuentras tu código?");
    expect(es).toContain("Spam");
    expect(es).toContain("Correo no deseado");
    expect(es).toContain("RestPilot");
    expect(es).toContain("No es spam");
    expect(es).not.toContain("Junk");
  });
  test("locale choice: any Spanish -> es-MX, English or unknown -> en", () => {
    expect(pickNoteLocale(["es-MX", "en-US"])).toBe("es-MX");
    expect(pickNoteLocale(["es"])).toBe("es-MX");
    expect(pickNoteLocale(["ES-419"])).toBe("es-MX");
    expect(pickNoteLocale(["en-US", "es-MX"])).toBe("en");
    expect(pickNoteLocale(["fr-FR"])).toBe("en");
    expect(pickNoteLocale([])).toBe("en");
    expect(pickNoteLocale(undefined)).toBe("en");
  });
});

describe("the rendered note", () => {
  test("English: visible text, role=note, language tag; not an alert or a toast", () => {
    const html = renderToString(<SpamNote locale="en" />);
    expect(decode(html)).toBe(EN);
    expect(html).toContain('role="note"');
    expect(html).toContain('lang="en"');
    expect(html).not.toContain('role="alert"');
    expect(html).toContain("text-foreground"); // full-contrast text, not text-muted-foreground
    expect(html).not.toContain("text-muted-foreground");
  });
  test("Spanish (es-MX)", () => {
    const html = renderToString(<SpamNote locale="es-MX" />);
    expect(decode(html)).toBe(SPAM_NOTE["es-MX"]);
    expect(html).toContain('lang="es-MX"');
    expect(html).toContain('role="note"');
  });
  test("with no locale given, the server render (and so the first client render) is English", () => {
    expect(decode(renderToString(<SpamNote />))).toBe(EN);
  });
  test("the decorative icon is hidden from assistive technology", () => {
    expect(renderToString(<SpamNote locale="en" />)).toContain('aria-hidden="true"');
  });
});

describe("where the note shows", () => {
  test("absent where no email was requested: sign-in, create-account and the link landing", async () => {
    for (const url of [
      "/auth",
      "/auth?mode=signup",
      "/auth/callback",
      "/auth/callback?token_hash=abc&type=signup",
    ]) {
      const html = await renderRoute(url);
      expect(html).not.toContain('data-testid="spam-note"');
      expect(decode(html)).not.toContain("Check your Spam or Junk folder");
    }
  });

  const authSrc = readFileSync(new URL("../src/routes/auth.tsx", import.meta.url), "utf8");
  const callbackSrc = readFileSync(
    new URL("../src/routes/auth.callback.tsx", import.meta.url),
    "utf8",
  );
  // The verify-code screen is the `step === "verify"` branch of the JSX (same screen for the
  // website and the native web shell: the shell only changes the user agent, not the route).
  const verifyBranch = authSrc.slice(
    authSrc.indexOf('{step === "verify" ? ('),
    authSrc.indexOf("</form>", authSrc.indexOf('{step === "verify" ? (')),
  );

  test("the verify-code screen renders the note, as inline content, next to the code field", () => {
    expect(verifyBranch).toContain("<SpamNote />");
    expect(verifyBranch.indexOf("<SpamNote />")).toBeLessThan(verifyBranch.indexOf('name="code"'));
  });

  test("the verify screen keeps the bounded manual resend, the countdown and the support route", () => {
    expect(verifyBranch).toContain("Resend email (${resendIn}s)");
    expect(verifyBranch).toContain("disabled={loading || resendIn > 0}");
    expect(verifyBranch).toContain("support@restpilotai.com");
    // No automatic resend loop was added.
    expect(authSrc).not.toMatch(/setInterval\([^)]*handleResend/);
  });

  test("the note is never shown through a toast", () => {
    for (const src of [authSrc, callbackSrc]) {
      expect(src).not.toMatch(/toast[.\w]*\(\s*SPAM_NOTE/);
    }
  });

  test("a reset email request (Forgot Password) shows the note only after it was accepted", () => {
    const fn = authSrc.slice(authSrc.indexOf("async function handleForgotPassword"));
    const okPath = fn.indexOf("setResetRequested(true)");
    expect(okPath).toBeGreaterThan(-1);
    expect(okPath).toBeLessThan(fn.indexOf("} catch (err)"));
    expect(authSrc).toContain('{resetRequested && mode === "signin" && <SpamNote />}');
  });

  test("the failed-link screen shows the note only after a replacement email was requested", () => {
    const ok = callbackSrc.indexOf("setNewEmailRequested(true)");
    expect(ok).toBeGreaterThan(callbackSrc.indexOf("if (error) toast.error(error.message);"));
    expect(callbackSrc).toContain("{newEmailRequested ? (");
  });

  test("account-existence-neutral language is unchanged", () => {
    expect(authSrc).toContain("If that email exists, a reset link is on the way.");
    expect(verifyBranch).not.toMatch(/already (exists|registered)/i);
  });

  test("terms / privacy handling is untouched on the screens the note was added to", () => {
    expect(authSrc).toContain("rememberAcceptanceAtSignup(cleanEmail, SIGNUP_DOCS)");
    expect(authSrc).toContain('to="/legal/terms"');
    expect(authSrc).toContain('to="/legal/privacy"');
  });
});

describe("a late password-reset response after the customer changed mode", () => {
  test("the gate ignores a response whose screen was left, and accepts the current one", () => {
    const gate = createRequestGate();
    const first = gate.begin();
    expect(gate.isCurrent(first)).toBe(true);
    gate.invalidate(); // switchMode()
    expect(gate.isCurrent(first)).toBe(false);
    const second = gate.begin();
    expect(gate.isCurrent(first)).toBe(false);
    expect(gate.isCurrent(second)).toBe(true);
  });

  test("simulated flow: reset sent, user opens Create Account, the late success changes nothing", async () => {
    const gate = createRequestGate();
    let resetRequested = false;
    let notice: string | null = null;
    let resolveReset!: () => void;
    const pending = new Promise<void>((r) => (resolveReset = r));
    async function forgot() {
      const id = gate.begin();
      await pending;
      if (!gate.isCurrent(id)) return;
      notice = "If that email exists, a reset link is on the way.";
      resetRequested = true;
    }
    const inFlight = forgot();
    gate.invalidate(); // customer taps "New here? Create an account"
    resolveReset();
    await inFlight;
    expect(resetRequested).toBe(false);
    expect(notice).toBeNull();
  });

  test("auth.tsx guards the late response, resets on every mode switch, and renders only on sign-in", () => {
    const src = readFileSync(new URL("../src/routes/auth.tsx", import.meta.url), "utf8");
    const forgot = src.slice(src.indexOf("async function handleForgotPassword"));
    expect(forgot).toContain("resetGate.current.begin()");
    // checked after the await in both the success and the failure path
    expect(
      forgot.match(/if \(!resetGate\.current\.isCurrent\(requestId\)\) return;/g)?.length,
    ).toBe(2);
    const sw = src.slice(src.indexOf("function switchMode"), src.indexOf("function goToVerify"));
    expect(sw).toContain("resetGate.current.invalidate()");
    expect(sw).toContain("setResetRequested(false)");
    expect(src).toContain('{resetRequested && mode === "signin" && <SpamNote />}');
  });
});
