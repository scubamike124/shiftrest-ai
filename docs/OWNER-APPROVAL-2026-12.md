# RestPilot AI: one approval for the database changes and the publish (17 Dec 2026)

**Status, 17 Dec 2026 06:20 UTC:** the owner approved "A, B, C and publish". A, B and C are applied to the live database and checked (see `docs/HANDOVER-CODEX-2026-12.md` §13). A later owner message said "A and B and publish"; C was already in place by then, is inert, and the owner has been asked whether to keep it. The owner then chose to remove C: it is switched off again (earlier Premium rule restored, the two empty tables closed to everyone). Fix D (below) was approved and applied. Details: `docs/HANDOVER-CODEX-2026-12.md` §14.

## Why this cannot wait long

The live database stopped receiving changes on 6 July 2026 (last applied: `20260706024629`). Two changes that are already in the code were never applied to it. Checked on the live database on 17 Dec 2026:

| Finding | Evidence | Effect today |
|---|---|---|
| Any signed-in user can raise their own daily AI allowance | `user_prefs` has only the `user_prefs_set_updated_at` trigger; signed-in users may update the `ai_daily_token_cap` column | A user can lift the free limit of 15,000 tokens a day and spend AI usage at the owner's cost |
| Any signed-in user can ask whether any other user is over their AI limit | `has_ai_budget` is callable by signed-in users | Small information leak |
| Live voice cannot start on the current code | `claim_voice_session`, `end_voice_session`, `charge_voice_overage` do not exist | The code refuses voice when they are missing (it fails closed). Publishing without change B would switch live voice off |

## The three database changes

| | File | What it does | Risk | Needed for |
|---|---|---|---|---|
| A | `supabase/migrations/20261115060000_lock_ai_daily_token_cap.sql` | Adds a guard so only the backend can change a user's AI allowance. No data is changed | Low. Safe to run twice | Security, now |
| B | `supabase/migrations/20261115070000_voice_session_ledger_and_budget_rpc_lockdown.sql` | Closes the AI-limit lookup to the backend only; adds the three live-voice accounting functions (backend only) | Low. Adds functions, changes one permission | Security, and live voice after publish |
| C | `supabase/pending-migrations/20261115120000_store_entitlements.sql` | Adds two tables and one function for App Store subscriptions; Premium also counts an active App Store subscription. Stripe rules unchanged | Low. Additive. Nothing writes to it until Apple purchases are switched on | Apple purchases only. Can wait |

Recommended: approve A and B now, C when the Apple setup starts.

Order: A, then B, then check (trigger present, voice functions present, a signed-in user's attempt to change the allowance is ignored), then publish.

## The publish

Publishing sends the current `main` to restpilotai.com. Compared with the live build of 17 Aug 2026 it:

- removes the $99 lifetime offer (existing lifetime members keep Premium);
- keeps $7.99 monthly, $49.99 annual, the 14-day trial and website checkout;
- adds the AI permission step, crisis safeguards, signed wearable connections, the corrected robots.txt and privacy policy date;
- adds the Apple pieces, all switched off: in-app purchase preparation, Apple Health card and phone reminders (visible only inside the iPhone app).

Expected results after publishing:

- `node scripts/post-publish-verify.mjs`: all 24 checks pass (today 12 fail, all from the old build).
- `python3 scripts/qa/readonly-smoke.py https://restpilotai.com`: 87 of 89 pass. The 2 that remain look for an "app preview" link that exists only on the Railway line.

Rollback: Lovable keeps earlier versions; the previous build can be restored from the version history and published again. Changes A to C add things only, so the older build keeps working with them in place.

## Not part of this approval

- Apple setup (App Store Connect, purchase provider): see `docs/HANDOVER-CODEX-2026-12.md` §7.
- Raising `zod` to version 4 for one remaining advisory: a major upgrade that needs its own test pass.
- Database notices that predate this work: email-queue and rate-limit helper functions callable without signing in, and the `pg_net` extension in the public schema.

## Fix D: approved and applied (found by the deep security scan, 17 Dec 2026)

Six backend helper functions in the live database can be run by anyone, signed in or not: `enqueue_email`, `read_email_batch`, `delete_email`, `move_to_dlq`, `email_queue_dispatch`, `rate_limit_hit`. Checked on the live database: each grants EXECUTE to `anon` and `authenticated`. Effect: a stranger could read queued emails (including sign-in and password-reset links while they wait in the queue), delete them, queue email sent as RestPilot, or use up another person's request limit.

The app calls all six only from the backend with the service role (`src/routes/lovable/email/*`, `src/lib/email/send.server.ts`, `src/lib/api/ratelimit.server.ts`), and the queue dispatch runs from the database's own scheduler. The fix removes EXECUTE from `PUBLIC`, `anon` and `authenticated` and keeps it for `service_role`. No data changes. Check afterwards: a password-reset request still sends its email.

This gap is in the live database today and does not depend on the publish.
