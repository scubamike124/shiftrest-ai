/**
 * The sign-in of Apple's App Review, prepared when White Glove (Amber HQ) asks for it: docs/reviewer-account.md is the
 * contract. Taken from Valora Style, with the same rules.
 *
 * Nobody types a secret. The caller is never believed: this site asks HQ at its own fixed address whether it sent this
 * request. HQ says yes once per request and only while it is waiting for the answer. The new password goes into that one
 * answer; it is never logged and never stored in readable form.
 */
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { REVIEWER_AFTER_EMAIL, REVIEWER_EMAIL } from "./review-address";

export const HQ_REVIEWER_URL =
  "https://hq.amberoneai.com/api/testflight-upload/runner/reviewer-request";
export const REVIEWER_BUNDLE_ID = "com.restpilotai.app";
/** The sample shifts reviewer_account_reset enters (docs/storekit/2026-12-25-reviewer-account.sql). */
export const REVIEWER_SHIFTS = 5;
const REQUEST_ID = /^[A-Za-z0-9_-]{32,128}$/;
const MAX_AGE_MS = 5 * 60_000;
const MAX_BODY = 1_000;
/** HQ waits 25 seconds. A password set after that would reach nobody, and the one Apple holds would be gone. */
const PASSWORD_BY_MS = 15_000;

/** Every reason an answer can give, with its HTTP status. */
const STATUS = {
  bad_request: 400,
  wrong_app: 400,
  stale: 400,
  refused: 401,
  already_used: 409,
  rate_limited: 429,
  busy: 429,
  hq_unreachable: 503,
  unavailable: 503,
  account_failed: 500,
  too_slow: 503,
  password_failed: 500,
  sign_in_failed: 500,
} as const;
export type Reason = keyof typeof STATUS;

const answer = (body: object, status: number) =>
  Response.json(body, { status, headers: { "cache-control": "no-store" } });
const no = (reason: Reason) => answer({ v: 1, ok: false, code: reason }, STATUS[reason]);

// The database's own functions of docs/storekit are not in the generated types.
type Admin = SupabaseClient;
export type ReviewerRequest = { v: 1; bundleId: string; requestId: string; at: string };

function parse(text: string, now: number): ReviewerRequest | Reason {
  let q: Record<string, unknown>;
  try {
    q = JSON.parse(text);
  } catch {
    return "bad_request";
  }
  if (!q || typeof q !== "object" || Array.isArray(q) || q.v !== 1) return "bad_request";
  if (typeof q.requestId !== "string" || !REQUEST_ID.test(q.requestId)) return "bad_request";
  if (typeof q.at !== "string" || !Number.isFinite(Date.parse(q.at))) return "bad_request";
  if (q.bundleId !== REVIEWER_BUNDLE_ID) return "wrong_app";
  if (Math.abs(now - Date.parse(q.at)) > MAX_AGE_MS) return "stale";
  return { v: 1, bundleId: q.bundleId, requestId: q.requestId, at: q.at };
}

/** Did HQ send this request? Only the exact answer {"ok":true} from HQ's fixed address counts as yes. */
async function sentByHq(q: ReviewerRequest): Promise<"ok" | "refused" | "hq_unreachable"> {
  try {
    const res = await fetch(HQ_REVIEWER_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ v: 1, bundleId: q.bundleId, requestId: q.requestId }),
      redirect: "manual",
      signal: AbortSignal.timeout(5_000),
    });
    const body = (await res.json().catch(() => null)) as { ok?: unknown } | null;
    if (res.status === 200 && body?.ok === true) return "ok";
    if (body?.ok === false && res.status < 500 && res.status !== 429) return "refused";
    console.error(`[reviewer-account] HQ answered HTTP ${res.status}`);
  } catch (e) {
    console.error(
      "[reviewer-account] HQ could not be asked:",
      e instanceof Error ? e.name : "unknown",
    );
  }
  return "hq_unreachable";
}

/** 24 characters without look-alikes: about 139 bits. */
function newPassword(): string {
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789";
  let out = "";
  while (out.length < 24) {
    for (const b of crypto.getRandomValues(new Uint8Array(32))) {
      // Values past the last whole multiple would make some characters likelier.
      if (b < 256 - (256 % chars.length) && out.length < 24) out += chars[b % chars.length];
    }
  }
  return out;
}

class Stop extends Error {
  readonly reason: Reason;
  constructor(reason: Reason, detail: string) {
    super(detail);
    this.reason = reason;
  }
}

/** One account: found or made, then emptied and filled by the database in one step. Nothing more than a customer. */
async function prepareAccount(db: Admin, email: string): Promise<string> {
  const reset = async () => {
    const { data, error } = await db.rpc("reviewer_account_reset", { _email: email });
    if (error) throw new Stop("account_failed", `reset: ${error.code ?? "?"} ${error.message}`);
    return typeof data === "string" ? data : null;
  };
  const existing = await reset();
  if (existing) return existing;
  // This first password is thrown away: the one in the answer is set last.
  const made = await db.auth.admin.createUser({
    email,
    password: newPassword(),
    email_confirm: true,
  });
  if (made.error || !made.data.user) throw new Stop("account_failed", "could not be created");
  const id = await reset();
  if (id !== made.data.user.id) throw new Stop("account_failed", "the new account was not found");
  return id;
}

/** Sets the password, signs in with it the way the reviewer will, and ends all sessions. */
async function renewSignIn(db: Admin, id: string, email: string, password: string): Promise<void> {
  const set = await db.auth.admin.updateUserById(id, {
    password,
    email_confirm: true,
    ban_duration: "none",
  });
  if (set.error) throw new Stop("password_failed", `status ${set.error.status ?? "?"}`);
  const url = process.env.SUPABASE_URL,
    key = process.env.SUPABASE_PUBLISHABLE_KEY;
  if (!url || !key) throw new Stop("sign_in_failed", "no public key");
  const customer = createClient(url, key, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  const signed = await customer.auth.signInWithPassword({ email, password });
  if (signed.error || signed.data.user?.id !== id || !signed.data.session)
    throw new Stop("sign_in_failed", `status ${signed.error?.status ?? "?"}`);
  const out = await db.auth.admin.signOut(signed.data.session.access_token, "global");
  if (out.error)
    throw new Stop("sign_in_failed", `older sessions: status ${out.error.status ?? "?"}`);
}

/** The body, or null when it is too long: refused by its stated length before anything is read, and while reading if that was untrue. */
async function smallBody(request: Request): Promise<string | null> {
  if (Number(request.headers.get("content-length") ?? 0) > MAX_BODY) return null;
  const reader = request.body?.getReader();
  if (!reader) return null;
  const decoder = new TextDecoder();
  let text = "",
    size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return text + decoder.decode();
      size += value.byteLength;
      if (size > MAX_BODY) {
        void reader.cancel().catch(() => {});
        return null;
      }
      text += decoder.decode(value, { stream: true });
    }
  } catch {
    return null;
  }
}

/** Counts one call. Unlike enforceRateLimit, a limit that cannot be checked refuses. */
async function limit(
  db: Admin,
  key: string,
  max: number,
  seconds: number,
): Promise<"ok" | "limited" | "unknown"> {
  const ms = seconds * 1000;
  const { data, error } = await db.rpc("rate_limit_hit", {
    _bucket_key: `reviewer-account:${key}`,
    _window_start: new Date(Math.floor(Date.now() / ms) * ms).toISOString(),
    _increment: 1,
  });
  if (error || !Number.isFinite(Number(data ?? NaN))) return "unknown";
  return Number(data) <= max ? "ok" : "limited";
}

async function sha256(text: string): Promise<string> {
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(hash), (b) => b.toString(16).padStart(2, "0")).join("");
}

export async function handleReviewerAccount(request: Request): Promise<Response> {
  const began = Date.now();
  const text = await smallBody(request);
  const q = text === null ? "bad_request" : parse(text, Date.now());
  if (typeof q === "string") return no(q);

  const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
  const db = supabaseAdmin as unknown as Admin;
  const ip =
    request.headers.get("cf-connecting-ip") ||
    request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ||
    "unknown";
  try {
    // Before HQ is asked: strangers cannot make this site call it without end.
    for (const [key, max, seconds] of [
      [`ip:${ip}`, 5, 600],
      ["all", 25, 60],
    ] as const) {
      const state = await limit(db, key, max, seconds);
      if (state !== "ok") return no(state === "limited" ? "rate_limited" : "unavailable");
    }
    // Each request id is taken once, whatever comes of it. Only its hash is kept. It is stale after 5 minutes, so the
    // day it is remembered for may end at midnight: a second use then is refused by its age, or by HQ.
    const first = await limit(db, `request:${await sha256(q.requestId)}`, 1, 86_400);
    if (first !== "ok") return no(first === "limited" ? "already_used" : "unavailable");
  } catch {
    return no("unavailable");
  }

  const sender = await sentByHq(q);
  if (sender !== "ok") return no(sender);
  // Two genuine requests at the same moment would replace each other's password.
  const turn = await limit(db, "run", 1, 60).catch(() => "unknown" as const);
  if (turn !== "ok") return no(turn === "limited" ? "busy" : "unavailable");

  let at: Reason = "account_failed";
  try {
    const after = await prepareAccount(db, REVIEWER_AFTER_EMAIL);
    const main = await prepareAccount(db, REVIEWER_EMAIL);
    if (Date.now() - began > PASSWORD_BY_MS)
      throw new Stop("too_slow", `accounts ready after ${Date.now() - began} ms`);
    // Last, so that until here the sign-in Apple already has keeps working. One password for both: Apple has one field.
    at = "password_failed";
    const password = newPassword();
    await renewSignIn(db, after, REVIEWER_AFTER_EMAIL, password);
    await renewSignIn(db, main, REVIEWER_EMAIL, password);
    console.log("[reviewer-account] ready");
    return answer({ v: 1, ok: true, email: REVIEWER_EMAIL, password, items: REVIEWER_SHIFTS }, 200);
  } catch (e) {
    const reason = e instanceof Stop ? e.reason : at;
    // The sign-in steps throw only what is written above (a status); anything else is named by its step alone.
    console.error(
      `[reviewer-account] ${reason}: ${e instanceof Stop ? e.message : "unexpected error"}`,
    );
    return no(reason);
  }
}
