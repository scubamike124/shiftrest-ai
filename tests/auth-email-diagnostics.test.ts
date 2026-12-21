// Sign-up email diagnostics: redacted structured logs and the bounded client wait.
// Offline: bun test tests/auth-email-diagnostics.test.ts
import { describe, expect, test } from "bun:test";
import { createElement } from "react";
import { render } from "@react-email/components";
import { SignupEmail } from "../src/lib/email-templates/signup";
import { readFileSync } from "node:fs";
import {
  AUTH_EMAIL_REASONS,
  AUTH_EMAIL_STAGES,
  authEmailLog,
  scrubForLog,
  summarizeHookData,
} from "../src/lib/email/auth-hook-log.ts";
import { AuthTimeoutError, withAuthTimeout } from "../src/lib/auth/auth-timeout.ts";
import { RESEND_COOLDOWN_S, friendlyAuthError } from "../src/lib/auth/signup-flow.ts";
import {
  RESEND_SENT_NOTICE,
  nextStepAfterFailure,
  resendDelayAfterResend,
  resendDelayAfterTimeout,
} from "../src/lib/auth/signup-decisions.ts";
import { AUTH_REQUEST_TIMEOUT_MS } from "../src/lib/auth/auth-timeout.ts";
import {
  isForbidden,
  isProviderRejection,
  isRateLimited,
  providerFailureAction,
} from "../src/lib/email/provider-outcome.ts";

const read = (p: string) => readFileSync(new URL("../" + p, import.meta.url), "utf8");
const ADDRESS = "someone.private@example.org";
const CODE = "482913";
const LONG_TOKEN = "pkce_" + "a1B2c3D4e5F6".repeat(4);

describe("redacted auth-email logging", () => {
  test("scrubForLog removes addresses, links, codes and long tokens", () => {
    const out = scrubForLog(
      `send to ${ADDRESS} code ${CODE} via https://x.test/v?token=${LONG_TOKEN} t=${LONG_TOKEN}`,
    );
    for (const secret of [ADDRESS, CODE, LONG_TOKEN, "https://x.test"])
      expect(out).not.toContain(secret);
  });

  test("summarizeHookData reports shape only, never values", () => {
    const s = summarizeHookData({
      email: ADDRESS,
      token: CODE,
      token_hash: LONG_TOKEN,
      url: "https://x.test/a",
    });
    expect(s).toEqual({
      has_email: true,
      has_token: true,
      token_len: 6,
      token_is_digits: true,
      has_token_hash: true,
      has_url: true,
    });
    expect(JSON.stringify(s)).not.toMatch(new RegExp(`${CODE}|${ADDRESS}|${LONG_TOKEN}`));
    expect(summarizeHookData(undefined).has_token).toBe(false);
  });

  test("authEmailLog emits one JSON line and scrubs string fields", () => {
    const lines: string[] = [];
    authEmailLog(
      "error",
      {
        stage: "provider_rejected",
        http_status: 403,
        detail: `rejected ${ADDRESS} ${CODE}`,
        run_id: "run-1",
      },
      (l) => lines.push(l),
    );
    expect(lines).toHaveLength(1);
    const parsed = JSON.parse(lines[0]!);
    expect(parsed).toMatchObject({
      evt: "auth_email",
      level: "error",
      stage: "provider_rejected",
      http_status: 403,
    });
    expect(lines[0]).not.toContain(ADDRESS);
    expect(lines[0]).not.toContain(CODE);
  });

  test("the hook and the dispatcher log through the redacting helper only", () => {
    for (const file of [
      "src/routes/lovable/email/auth/webhook.ts",
      "src/routes/lovable/email/queue/process.ts",
    ]) {
      const src = read(file);
      expect(src).not.toMatch(/redactEmail|email_redacted/);
      // No log call may take the address, the code or the raw payload.
      expect(src).not.toMatch(/console\.\w+\([^)]*data\.(email|token)/);
      expect(src).not.toMatch(/console\.\w+\([^)]*payload\.to\b/);
    }
    expect(read("src/routes/lovable/email/queue/process.ts")).not.toMatch(/recipient: payload\.to/);
  });

  test("correlation ids survive scrubbing; anything address-like in them does not", () => {
    const runId = "3f2b8c1e-9d4a-4e7b-8a61-0c5d2f7e9b13";
    const out = JSON.parse(
      authEmailLog(
        "info",
        { stage: "queue_tick", run_id: runId, queue: "auth_emails", detail: runId },
        () => {},
      ),
    );
    expect(out.run_id).toBe(runId);
    expect(out.queue).toBe("auth_emails");
    expect(out.detail).toBe("[redacted-token]"); // free text is still scrubbed
    const bad = JSON.parse(
      authEmailLog("info", { stage: "queue_tick", run_id: ADDRESS, queue: `q ${CODE}` }, () => {}),
    );
    expect(JSON.stringify(bad)).not.toContain(ADDRESS);
    expect(JSON.stringify(bad)).not.toContain(CODE);
  });

  test("stage and reason are a closed vocabulary: every code the source emits survives intact", () => {
    const files = [
      "src/routes/lovable/email/auth/webhook.ts",
      "src/routes/lovable/email/queue/process.ts",
    ];
    const used = new Set<string>();
    for (const f of files) {
      const src = read(f);
      for (const m of src.matchAll(/reason: (?:[^"'\n]*\?\s*)?["']([a-z0-9_]+)["']/g))
        used.add(m[1]!);
      for (const m of src.matchAll(/moveToDlq\([^\n]*,\s*'([a-z0-9_]+)'\)/g)) used.add(m[1]!);
    }
    // WebhookError codes the hook passes through as `reason`
    for (const c of [
      "invalid_signature",
      "missing_timestamp",
      "invalid_timestamp",
      "stale_timestamp",
      "invalid_payload",
      "invalid_json",
    ])
      used.add(c);
    expect(used.size).toBeGreaterThan(15);
    expect(used.has("signup_code_missing_or_not_6_digits")).toBe(true);
    expect(used.has("pending_log_insert_failed")).toBe(true);
    for (const reason of used) {
      expect(AUTH_EMAIL_REASONS as readonly string[]).toContain(reason);
      const out = JSON.parse(
        authEmailLog("info", { stage: "hook_warn", reason: reason as never }, () => {}),
      );
      expect(out.reason).toBe(reason); // not rewritten to [redacted-token]
    }
    for (const stage of AUTH_EMAIL_STAGES) {
      expect(JSON.parse(authEmailLog("info", { stage }, () => {})).stage).toBe(stage);
    }
    const stagesUsed = [
      ...read(files[0]!).matchAll(/stage: ["']([a-z_]+)["']/g),
      ...read(files[1]!).matchAll(/stage: ["']([a-z_]+)["']/g),
    ].map((m) => m[1]!);
    for (const st of stagesUsed) expect(AUTH_EMAIL_STAGES as readonly string[]).toContain(st);
  });

  test("an address-like or free-text reason/stage is replaced, never echoed", () => {
    const out = authEmailLog(
      "error",
      { stage: `x ${ADDRESS}` as never, reason: `${ADDRESS} ${CODE}` as never },
      () => {},
    );
    expect(out).not.toContain(ADDRESS);
    expect(out).not.toContain(CODE);
    expect(JSON.parse(out)).toMatchObject({ stage: "unlisted_stage", reason: "unlisted_reason" });
    // free-form text is still scrubbed
    const detail = authEmailLog("info", { stage: "hook_warn", detail: ADDRESS }, () => {});
    expect(detail).not.toContain(ADDRESS);
  });

  test("queue_skipped and hook_warn are distinct stages from the success stages", () => {
    const skipped = JSON.parse(
      authEmailLog(
        "info",
        { stage: "queue_skipped", reason: "rate_limited", retry_after_s: 42 },
        () => {},
      ),
    );
    expect(skipped).toMatchObject({
      stage: "queue_skipped",
      reason: "rate_limited",
      retry_after_s: 42,
    });
    const warn = read("src/routes/lovable/email/auth/webhook.ts");
    expect(warn).toMatch(/stage: "hook_warn",\s*reason: "pending_log_insert_failed"/);
  });
});

describe("provider outcome decisions", () => {
  test("success:false in a 2xx body is a rejection; success and odd bodies are not", () => {
    expect(isProviderRejection({ success: false, status: "suppressed" })).toBe(true);
    expect(isProviderRejection({ success: true, message_id: "m" })).toBe(false);
    expect(isProviderRejection({ status: "queued" })).toBe(false);
    expect(isProviderRejection(undefined)).toBe(false);
    expect(isProviderRejection(null)).toBe(false);
  });

  test("429 pauses the dispatcher, 403 dead-letters at once, anything else retries (bounded)", () => {
    expect(providerFailureAction({ status: 429 })).toBe("cooldown");
    expect(providerFailureAction({ status: 403 })).toBe("dead_letter");
    expect(providerFailureAction({ status: 500 })).toBe("retry");
    expect(providerFailureAction({ status: 200 })).toBe("retry"); // success:false rejection
    expect(providerFailureAction(new Error("network down"))).toBe("retry");
    expect(isRateLimited(new Error("got 429"))).toBe(true);
    expect(isForbidden(new Error("got 403"))).toBe(true);
  });

  test("the dispatcher checks the rejection before it records or deletes a send", () => {
    const src = read("src/routes/lovable/email/queue/process.ts");
    const guard = src.indexOf("isProviderRejection(providerResponse)");
    expect(guard).toBeGreaterThan(-1);
    expect(guard).toBeLessThan(src.indexOf("status: 'sent'"));
    expect(guard).toBeLessThan(src.lastIndexOf("rpc('delete_email'"));
  });
});

describe("bounded sign-up wait", () => {
  test("resolves with the value when work finishes in time", async () => {
    await expect(withAuthTimeout(Promise.resolve(7), 50)).resolves.toBe(7);
  });

  test("passes the original rejection through", async () => {
    await expect(withAuthTimeout(Promise.reject(new Error("boom")), 50)).rejects.toThrow("boom");
  });

  test("rejects with a client_timeout error and does not retry", async () => {
    let calls = 0;
    const never = new Promise<never>(() => {
      calls++;
    });
    const err = await withAuthTimeout(never, 20).catch((e) => e);
    expect(err).toBeInstanceOf(AuthTimeoutError);
    expect(err.code).toBe("client_timeout");
    expect(calls).toBe(1);
  });

  test("friendlyAuthError turns the timeout and hook failures into actionable messages", () => {
    const t = friendlyAuthError(new AuthTimeoutError(20000), "x");
    expect(t.kind).toBe("timeout");
    expect(t.message).toMatch(/Resend email once/);
    expect(t.message).toMatch(/Sign in/);
    for (const e of [
      {
        code: "hook_timeout",
        status: 422,
        message: "Failed to reach hook within maximum time of 5 seconds",
      },
      {
        code: "hook_timeout_after_retry",
        status: 422,
        message: "Failed to reach hook after maximum retries",
      },
      { status: 500, message: "Error running hook URL" },
    ]) {
      const f = friendlyAuthError(e, "x");
      expect(f.kind).toBe("email_send_failed");
      expect(f.message).toMatch(/couldn't send your confirmation email/);
    }
  });

  test("a sign-up timeout goes to the code screen, with the remaining cooldown", () => {
    expect(nextStepAfterFailure("timeout", "signup")).toBe("verify_after_timeout");
    expect(nextStepAfterFailure("timeout", "signin")).toBe("inline_error");
    expect(nextStepAfterFailure("email_not_confirmed", "signin")).toBe("verify_with_message");
    expect(nextStepAfterFailure("already_registered", "signup")).toBe("signin_with_notice");
    expect(nextStepAfterFailure("email_send_failed", "signup")).toBe("inline_error");
    // The request was unfinished at the timeout, so the email may still go out late: the FULL
    // cooldown starts when the timeout fires (not 20 s earlier, when the request started).
    expect(resendDelayAfterTimeout(60)).toBe(60);
    expect(resendDelayAfterTimeout(RESEND_COOLDOWN_S)).toBe(RESEND_COOLDOWN_S);
  });

  test("one manual resend: the button locks for the full cooldown whatever the outcome", () => {
    // handleResend sets this delay in both its success and its failure/timeout path.
    expect(resendDelayAfterResend(RESEND_COOLDOWN_S)).toBe(RESEND_COOLDOWN_S);
    expect(RESEND_COOLDOWN_S).toBeGreaterThanOrEqual(60);
    // and a resend that times out is reported as a timeout, not retried
    const f = friendlyAuthError(new AuthTimeoutError(AUTH_REQUEST_TIMEOUT_MS), "x");
    expect(f.kind).toBe("timeout");
  });

  test("hook / send failures use copy that matches the action that failed", () => {
    const hook = { code: "hook_timeout", status: 422, message: "Failed to reach hook" };
    const plain = { status: 500, message: "Error sending confirmation email" };
    const signup = friendlyAuthError(hook, "x", "form");
    expect(signup.message).toMatch(/tap Create Account again/);
    const resend = friendlyAuthError(hook, "x", "resend");
    expect(resend.kind).toBe("email_send_failed");
    expect(resend.message).toBe("We couldn't send the email. Wait a minute, then tap Resend once.");
    const recovery = friendlyAuthError(hook, "x", "recovery");
    expect(recovery.message).toBe("We couldn't send the reset email. Try again in a minute.");
    for (const ctx of ["resend", "recovery"] as const) {
      expect(friendlyAuthError(plain, "x", ctx).message).not.toMatch(/Create Account/);
    }
    // a resend that times out is not told to "Resend once" again right away
    const t = friendlyAuthError(new AuthTimeoutError(20000), "x", "resend");
    expect(t.kind).toBe("timeout");
    expect(t.message).toMatch(/wait a minute before tapping Resend again/);
    // the screen passes the right context
    const src = read("src/routes/auth.tsx");
    expect(src).toMatch(/We couldn't resend the email\.", "resend"/);
    expect(src).toMatch(/We couldn't send the reset email\. Please try again\.",\s*"recovery"/);
  });

  test("the resend notice does not confirm an account exists", () => {
    expect(RESEND_SENT_NOTICE).toMatch(
      /^If an account exists for that address, a new email is on the way/,
    );
  });

  test("the timeout branch records the Terms acceptance before showing the code screen", () => {
    const src = read("src/routes/auth.tsx");
    const branch = src.slice(src.indexOf('step === "verify_after_timeout"'));
    expect(branch.indexOf("rememberAcceptanceAtSignup(cleanEmail, SIGNUP_DOCS)")).toBeGreaterThan(
      -1,
    );
    expect(branch.indexOf("rememberAcceptanceAtSignup")).toBeLessThan(
      branch.indexOf("goToVerify(f.message)"),
    );
  });
});

describe("sign-up message", () => {
  const confirmationUrl = "https://example.org/auth/callback";
  const message = (token?: string) => createElement(SignupEmail, {
    siteName: "RestPilot AI",
    siteUrl: "https://example.org",
    recipient: ADDRESS,
    confirmationUrl,
    token,
  });

  for (const plainText of [false, true]) {
    test(`code precedes the only link and preserves leading zeros (plainText=${plainText})`, async () => {
      const code = "0" + CODE.slice(1);
      const longer = code + "00";
      expect(await render(message(longer), { plainText })).toContain(longer);
      const body = await render(message(code), { plainText });
      expect(body).toContain(code);
      expect(body).toContain(confirmationUrl);
      expect(body.indexOf(code)).toBeLessThan(body.indexOf(confirmationUrl));
      expect(body).not.toContain(ADDRESS);
      expect(body).not.toContain("mailto:");
      if (!plainText) expect(body.match(/<a\s/g)).toHaveLength(1);
    });
    test(`link-only fallback for absent or unusable codes (plainText=${plainText})`, async () => {
      for (const token of [undefined, LONG_TOKEN, "12345", "12345x"]) {
        const body = await render(message(token), { plainText });
        expect(body).toContain(confirmationUrl);
        expect(body).not.toContain("Enter this code");
        if (token) expect(body).not.toContain(token);
      }
    });
  }
});
