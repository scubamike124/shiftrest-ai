// Redacted, structured log lines for the auth-email path (Supabase Auth hook -> queue -> provider).
// No framework imports so it is unit-testable offline (tests/auth-email-diagnostics.test.ts).
//
// Why: a customer's sign-up produced no email and nothing in our own logs said which stage lost
// it. These lines answer "did the hook run, did it enqueue, did the provider accept it" with
// event names, HTTP statuses and durations only. They NEVER carry an address, a code, a token,
// a link or a provider response body. Search the platform logs for `"evt":"auth_email"`.

// Closed vocabularies. `stage` and `reason` are fixed machine codes that the runbook searches for,
// so they are emitted verbatim and never scrubbed (scrubbing would rewrite any 24+ character
// identifier such as `signup_code_missing_or_not_6_digits` to "[redacted-token]"). A value that
// is not listed is replaced by a listed placeholder, so free text can never ride in these fields.
export const AUTH_EMAIL_STAGES = [
  "hook_rejected", // signature / payload / config problem: Supabase Auth sees a non-2xx
  "hook_enqueue_failed", // could not put the message on the queue: Supabase Auth sees a 500
  "hook_enqueued", // accepted: the dispatcher still has to send it
  "hook_warn", // hook accepted the mail but a side effect failed (e.g. the audit-log insert)
  "dispatcher_rejected", // the cron-driven dispatcher call was refused (bad/missing key, missing env)
  "queue_skipped", // dispatcher tick skipped (rate-limit cooldown)
  "queue_tick", // dispatcher read messages from a queue
  "provider_accepted", // provider returned 2xx and success was not false
  "provider_rejected", // provider non-2xx, or 2xx with success:false
  "queue_dropped", // moved to the dead-letter queue (TTL, retries, 403)
] as const;
export type AuthEmailStage = (typeof AUTH_EMAIL_STAGES)[number];

export const AUTH_EMAIL_REASONS = [
  // hook (webhook.ts)
  "missing_lovable_api_key",
  "invalid_signature",
  "missing_timestamp",
  "invalid_timestamp",
  "stale_timestamp",
  "invalid_payload",
  "invalid_json",
  "verification_failed",
  "missing_run_id",
  "unsupported_version",
  "unknown_email_type",
  "missing_supabase_env",
  "enqueue_rpc_error",
  "pending_log_insert_failed",
  "signup_code_missing_or_not_6_digits",
  // dispatcher (process.ts)
  "missing_env",
  "dispatcher_no_bearer",
  "dispatcher_key_mismatch",
  "rate_limited",
  "ttl_exceeded",
  "max_retries_exceeded",
  "provider_forbidden",
  // fallback for a value outside this list
  "unlisted_reason",
] as const;
export type AuthEmailReason = (typeof AUTH_EMAIL_REASONS)[number];

const STAGE_SET: ReadonlySet<string> = new Set(AUTH_EMAIL_STAGES);
const REASON_SET: ReadonlySet<string> = new Set(AUTH_EMAIL_REASONS);

export type AuthEmailLogFields = {
  stage: AuthEmailStage;
  action_type?: string;
  run_id?: string;
  /** HTTP status WE answered with (hook) or the provider answered with (queue). */
  http_status?: number;
  /** Stable, value-free reason code from AUTH_EMAIL_REASONS. */
  reason?: AuthEmailReason;
  duration_ms?: number;
  [key: string]: string | number | boolean | null | undefined;
};

/** Replace anything address-, code- or token-shaped in free text before it is logged. */
export function scrubForLog(text: unknown, max = 200): string {
  const s =
    typeof text === "string" ? text : text instanceof Error ? text.message : String(text ?? "");
  return s
    .replace(/[^\s@<>"',;()]+@[^\s@<>"',;()]+/g, "[redacted-email]")
    .replace(/https?:\/\/\S+/g, "[redacted-url]")
    .replace(/\b[A-Za-z0-9_-]{24,}\b/g, "[redacted-token]")
    .replace(/\b\d{6,10}\b/g, "[redacted-code]")
    .slice(0, max);
}

/** Booleans and lengths only: enough to tell "the hook sent no 6-digit code" without the code. */
export function summarizeHookData(data: Record<string, unknown> | null | undefined): {
  has_email: boolean;
  has_token: boolean;
  token_len: number;
  token_is_digits: boolean;
  has_token_hash: boolean;
  has_url: boolean;
} {
  const d = data ?? {};
  const token = typeof d.token === "string" ? d.token : "";
  return {
    has_email: typeof d.email === "string" && d.email.length > 0,
    has_token: token.length > 0,
    token_len: token.length,
    token_is_digits: /^\d+$/.test(token),
    has_token_hash: Boolean(d.token_hash || d.token_hash_new),
    has_url: typeof d.url === "string" && d.url.length > 0,
  };
}

// Correlation ids (hook run id, queue name) must survive scrubbing or a hook line cannot be matched
// to its dispatcher line. They are kept only if they look like a plain id; anything else (an
// address, a link, spaces) is scrubbed like every other string.
const CORRELATION_KEYS = new Set(["run_id", "queue"]);
const PLAIN_ID = /^[A-Za-z0-9_.:-]{1,80}$/;
function keepId(v: string): string {
  return PLAIN_ID.test(v) ? v : scrubForLog(v, 120);
}

/** One JSON line. Only whitelisted primitive fields are emitted; strings are scrubbed. */
export function authEmailLog(
  level: "info" | "warn" | "error",
  fields: AuthEmailLogFields,
  sink: (line: string) => void = (line) =>
    (level === "info" ? console.log : level === "warn" ? console.warn : console.error)(line),
): string {
  const safe: Record<string, string | number | boolean | null> = { evt: "auth_email", level };
  for (const [k, v] of Object.entries(fields)) {
    if (v === undefined) continue;
    if (k === "stage") safe[k] = STAGE_SET.has(String(v)) ? String(v) : "unlisted_stage";
    else if (k === "reason") safe[k] = REASON_SET.has(String(v)) ? String(v) : "unlisted_reason";
    else if (typeof v === "string")
      safe[k] = CORRELATION_KEYS.has(k) ? keepId(v) : scrubForLog(v, 120);
    else safe[k] = v;
  }
  const line = JSON.stringify(safe);
  sink(line);
  return line;
}
