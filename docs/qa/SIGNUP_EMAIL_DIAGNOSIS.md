# Sign-up email did not arrive: where to look (no addresses needed)

Delivery is **not verified by anything in this repo**. It is verified only when a sign-up email
reaches an authorized test inbox. This page tells you which stage lost it.

## The path (four stages, two of them asynchronous)

1. App: `supabase.auth.signUp` (src/routes/auth.tsx). Supabase Auth creates the user and calls the
   **Send Email hook**.
2. Hook: `POST /lovable/email/auth/webhook` verifies the signature, renders the template and
   **enqueues** to pgmq `auth_emails`, then answers 200. Sign-up succeeds here even though nothing
   has been sent yet.
3. Dispatcher: pg_cron job `process-email-queue` (every 5 s, created outside this repo) calls
   `POST /lovable/email/queue/process` with the service-role key as Bearer. It sends through the
   Lovable email API from `noreply@notify.restpilotai.com`. Messages older than 15 min are dropped
   to the dead-letter queue.
4. Provider: Lovable email API (HTTP 403 = sender domain not verified; 429 = rate limited).

## Log lines (platform logs for the deployed app)

Every line is one JSON object with `"evt":"auth_email"`; none contains an address, code, token or
link. Fields: `stage`, `http_status`, `reason`, `action_type`, `run_id`, `duration_ms`.

| Search for | Meaning |
| --- | --- |
| `stage":"hook_enqueued"` for `action_type":"signup"` | Stage 2 worked. `duration_ms` over ~4000 risks Supabase's 5 s hook limit. `token_len":6,"token_is_digits":true` means the template had a 6-digit code to show. |
| `reason":"signup_code_missing_or_not_6_digits"` | Email would have no usable 6-digit code. |
| `stage":"hook_warn"` (`pending_log_insert_failed`) | The mail was queued but the audit row was not written. This is **not** a success line; do not count it as `hook_enqueued`. |
| No `hook_enqueued` at all after a sign-up | The hook is not reaching this deployment (hook URL / hook disabled / wrong host). |
| `stage":"hook_rejected"` (`invalid_signature`, `stale_timestamp`, `missing_lovable_api_key`, `missing_supabase_env`) | Stage 2 refused; Supabase Auth shows the customer an error. |
| `stage":"hook_enqueue_failed"` | Queue RPC failed (`pg_code`). |
| `stage":"queue_skipped"` `reason":"rate_limited"` | The dispatcher is paused by a provider 429 cooldown (`retry_after_s`); mail waits in the queue (15 min limit). |
| `stage":"queue_tick"` | Stage 3 is running and found mail. Never appearing after `hook_enqueued` = cron job missing/inactive/pointed at the wrong URL. |
| `stage":"dispatcher_rejected"` `dispatcher_key_mismatch` / `dispatcher_no_bearer` | cron's stored key differs from the deployment's service key. |
| `stage":"provider_accepted"` | Lovable accepted the send (this is "handed to provider", not "inbox"). |
| `stage":"provider_rejected"` with `http_status` 403 / 429 / 5xx | 403 = sender domain not verified or not allowed; 429 = rate limit (cooldown is honoured). |
| `stage":"queue_dropped"` | TTL exceeded, 5 failures, or 403: the message is in `auth_emails_dlq`. |

## What the customer sees

- Sign-up request not answered within 20 s: the code screen with "can't tell whether your email was
  sent". The email may still go out late, so **Resend stays locked for a full 60 s from the moment
  of the timeout** (Supabase's minimum interval between emails is 60 s). One manual Resend, no retries.
- Supabase could not reach the hook (`hook_timeout`): "couldn't send your confirmation email"
  (sign-up), "couldn't send the email, tap Resend once" (resend), "couldn't send the reset email"
  (Forgot Password).
- `stage` and `reason` values in the log are a fixed list (`AUTH_EMAIL_STAGES` /
  `AUTH_EMAIL_REASONS` in `src/lib/email/auth-hook-log.ts`) and are never scrubbed.

## Read-only SQL (SQL editor; selects no addresses)

```sql
select template_name, status, count(*) from public.email_send_log
 where created_at > now() - interval '3 hours' group by 1, 2 order by 1, 2;
select count(*) as waiting from pgmq.q_auth_emails;
select count(*) as dead_lettered from pgmq.q_auth_emails_dlq;
select jobname, schedule, active from cron.job where jobname = 'process-email-queue';
select status, count(*) from cron.job_run_details
 where jobid in (select jobid from cron.job where jobname = 'process-email-queue')
   and start_time > now() - interval '1 hour' group by 1;
select status_code, count(*) from net._http_response
 where created > now() - interval '1 hour' group by 1;
```

Reading: `pending` with no matching `sent` and `waiting > 0` = dispatcher not sending. `dlq`/`failed`
= provider side. Zero `pending` rows for the sign-up time = the hook never ran.
`status_code` 401/403 = key mismatch, 404 = cron points at the wrong URL.

## Settings that must be right (dashboards, not code)

- Auth → Email: **Confirm email ON**, **OTP length 6**, OTP expiry 3600 s or more, minimum
  interval between emails 60 s, **CAPTCHA protection OFF** (the app sends no captcha token), sign-ups enabled.
- Auth → Hooks: **Send Email** hook enabled, HTTPS URL
  `https://restpilotai.com/lovable/email/auth/webhook` (the live deployment, not a preview host).
- Auth → URL configuration: Site URL `https://restpilotai.com`; Redirect URLs include
  `https://restpilotai.com/auth/callback` and `https://restpilotai.com/reset-password`.
- Lovable Cloud → Emails: domain `notify.restpilotai.com` shows **Verified**.
- Deployed runtime secrets present (names only): `LOVABLE_API_KEY`, `SUPABASE_SERVICE_ROLE_KEY`,
  `VITE_SUPABASE_URL`. The pg_cron Vault secret `email_queue_service_role_key` must equal the
  current service-role key.
- cron job `process-email-queue`: active, 5 s, POSTing to
  `https://restpilotai.com/lovable/email/queue/process` (the repo's route; the original
  migration comment still says "Edge Function").
