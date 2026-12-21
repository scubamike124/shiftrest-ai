// Sign-up email diagnostics: redacted structured logs and the bounded client wait.
// Offline: bun test tests/auth-email-diagnostics.test.ts
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { authEmailLog, scrubForLog, summarizeHookData } from "../src/lib/email/auth-hook-log.ts";
import { AuthTimeoutError, withAuthTimeout } from "../src/lib/auth/auth-timeout.ts";
import { friendlyAuthError } from "../src/lib/auth/signup-flow.ts";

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
      expect(src).toContain("authEmailLog");
      expect(src).not.toMatch(/redactEmail|email_redacted/);
      // No log call may take the address, the code or the raw payload.
      expect(src).not.toMatch(/console\.\w+\([^)]*data\.(email|token)/);
      expect(src).not.toMatch(/console\.\w+\([^)]*payload\.to\b/);
    }
    expect(read("src/routes/lovable/email/queue/process.ts")).not.toMatch(/recipient: payload\.to/);
  });

  test("a provider 2xx with success:false is not recorded as sent", () => {
    const src = read("src/routes/lovable/email/queue/process.ts");
    expect(src.indexOf("providerResponse.success === false")).toBeGreaterThan(-1);
    expect(src.indexOf("providerResponse.success === false")).toBeLessThan(
      src.indexOf("status: 'sent'"),
    );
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

  test("auth.tsx bounds sign-up and resend and never loops", () => {
    const src = read("src/routes/auth.tsx");
    expect(src).toMatch(/withAuthTimeout\(\s*supabase\.auth\.signUp/);
    expect(src).toMatch(/withAuthTimeout\(\s*supabase\.auth\.resend/);
    expect(src).not.toMatch(/setInterval|while \(/);
  });
});
