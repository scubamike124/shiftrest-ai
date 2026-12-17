# RestPilot AI: handover to Codex (17 Dec 2026)

Written from the Lovable project (`main` of `scubamike124/shiftrest-ai`). Nothing was published, no database change was made, no money was spent, no new service was created, and no other project was touched.

## 1. Where things are

| Line | Ref | What it is |
|---|---|---|
| Lovable project / production source | `main` (see the commit that adds this file) | Runs on Lovable hosting with Lovable Cloud (backend ref `czsgjqfcjiuqirvmdlps`). restpilotai.com is published from here, by the owner only. |
| Release candidate | `codex/restpilot-railway-migration` @ `35b5def8ef06ad65a817b82bc5fca9baa6af6d8b` | The Railway hosting line. 238 commits ahead of and 69 behind `main` at its merge base `12aaebd`. Holds the native iPhone project (`ios-app/`, `ios-e2e/`, `.maestro/`), the Playwright/Maestro/Promptfoo QA system and the migration kit. |
| Live site | restpilotai.com, build `b-1786931160964` (17 Aug 2026) | Not republished since August. |

The two lines have **diverged on purpose**: the release candidate removes the Lovable integration (`src/integrations/lovable`, `.env*`, `bun.lock`), builds for a Node server and disables website payments. It cannot be merged over `main` without breaking the Lovable app. 143 shared files differ, about 130 exist only on the release candidate and about 40 only on `main`.

## 2. What was reconciled into `main` in this pass

Only work that was already reviewed and written for `main`:

- **PR #63 "Apple In-App Purchase on main via RevenueCat" (head `f21a6deb`, which contains PR #57)**, three-way merged onto current `main` (base `913ad4e`). 13 files applied cleanly, 6 were merged (`subscription.ts`, `__root.tsx`, `paywall.tsx`, `profile.tsx`, two tests); two overlaps were resolved by hand (paywall plan card keeps `aria-pressed`; the native-gate test keeps both allow-list entries). PRs #63 and #57 can now be closed as ported.
- Everything in it is **inert**: no RevenueCat key, `IAP_ENABLED` unset, webhook answers 404, the app keeps the neutral "Subscriptions aren't available in the app yet." notice.
- The store migration is **not applied**. It sits in `supabase/pending-migrations/20261115120000_store_entitlements.sql` and needs the owner's approval (see `docs/restpilot-upgrade-2026-11/APPLE-IAP-SETUP.md`, step 5).
- **Website checkout stays on** (owner decision, 17 Dec 2026): `VITE_WEB_CHECKOUT_ENABLED="true"` in `.env.production` and `.env.development`. The code default is still off, so if either file loses that line the website stops selling. `tests/web-checkout-flag.test.mjs` now fails if the line is missing.
- Four tests were adapted to `main`'s newer subscription read (it reads up to 20 rows so an expired row cannot hide a lifetime row).

Not brought over (release-candidate only): Railway hosting and migration kit, the native project, the QA system, Apple Health cards, native reminders, the Home redesign and themes, AI model failover. Each needs its own port to `main`, as #63 was.

## 3. Verified results (this pass)

| Check | Result |
|---|---|
| Unit tests, `node --test tests/*.test.mjs` | **550 pass, 0 fail, 15 skipped** (the 15 need a local PostgreSQL). Before this pass: 402 pass, 0 fail, 15 skipped. |
| Lovable build and typecheck | OK after every change |
| Preview `/`, `/pricing`, `/paywall` (browser) | $7.99, $49.99 and the 14-day trial shown; no $99, no "Founding"; purchase buttons present. `/paywall` mentions lifetime once, in the renewal disclosure for existing members. |
| Preview inside the app shell (`RestPilotApp/1.0.0` user agent) | `/pricing` and `/paywall` show the neutral notice and no prices |
| Sign-in page | Form and "Forgot Password?" render; a wrong password reaches the backend and is refused (HTTP 400) |
| Reset-password page | Renders; without a link it says the link is invalid or expired |
| Protected pages signed out | `/dashboard` redirects to `/auth?return=/dashboard` |
| Signed in as the owner (read-only) | `/dashboard`, `/profile`, `/companion`, `/plan`, `/memory`, `/events` load and stay on their route; saved name and data show; the AI permission dialog appears before any AI use |
| Backend | Auth service healthy (200); sign-up open, email confirmation required; email, Google and Apple sign-in enabled; data API answers; `/api/public/health` ok; `/api/ai` refuses signed-out callers (401) |
| Apple purchase webhook | POST answers 404 while `IAP_ENABLED` is unset (by design) |
| Lifetime | No new lifetime can be sold (UI and server, `tests/lifetime-discontinued.test.mjs`); existing lifetime rows are still honoured and never rewritten |

**Not verified in this pass** (say so rather than assume):
- Creating a new account and the password-recovery email end to end (both send real email and write to the production user database).
- A live AI Companion reply and live voice (they spend AI usage; voice needs a microphone).
- Adding or editing shifts and other writes (only the owner's real account was available, so nothing was written).
- Anything on a physical iPhone, StoreKit, RevenueCat, or TestFlight.
- A real Stripe checkout.

## 4. The "19 production test failures"

No document or script on `main` or on the release candidate records a set of 19 failures. What is measurable today:

- `node scripts/post-publish-verify.mjs` against **restpilotai.com: 12 PASS, 12 FAIL.** All 12 have one cause: the live site is still the 17 Aug build (old build id ×3, $99 lifetime on `/pricing` and `/paywall` and in the bundles ×3, no AI permission ×3, no crisis marker, "Reelo" wording, robots.txt host). They are fixed on `main` and clear when the owner publishes.
- The same script against the Lovable preview: 17 PASS, 2 WARN, 5 FAIL. The 5 are the script failing to find production bundle files on a development server, not product faults.

If the 19 come from another run (for example the Playwright suite on the release candidate), send the run log or its number.

## 5. Blockers, and who can clear them

1. **Publish** (owner): clears the 12 live failures and removes the $99 offer from the live site. Not done, by instruction.
2. **Hosting decision** (owner): Lovable (`main`) or Railway (release candidate). The iPhone app loads restpilotai.com, so the choice decides which line Codex prepares for TestFlight.
3. **Apple and RevenueCat setup** (owner): App ID with HealthKit, App Store Connect record, two subscriptions with 2-week free intro offers, sandbox testers, RevenueCat project and keys. Steps: `APPLE-IAP-SETUP.md` on `main`, `WHITE-GLOVE-READINESS.md` §5 on the release candidate. RevenueCat is a new outside account: confirm its cost before creating it.
4. **Store migration approval** (owner): the pending SQL above; additive only.
5. **Test account** for sign-up, recovery, Companion and scheduling write tests: a dedicated account, or approval to create a temporary one.
6. **Known open items**: a hydration attribute warning on `/auth`; the release candidate's QA items R3, R5, R6.

## 6. For Codex: White Glove and TestFlight

- The native project is **unchanged** at `35b5def8` under `ios-app/` (bundle id `com.restpilotai.app`, Capacitor 6, RevenueCat plugin 9.2.2, HealthKit read-only plugin, `RestPilot.storekit`). It was not copied to `main`; keep one copy.
- The app identifies itself with `RestPilotApp/<version>` in the user agent; `main` refuses website checkout and the Stripe portal for it, and shows the App Store paywall only when the server reports `iapReady`.
- Product ids on both sides: `restpilot_monthly` ($7.99), `restpilot_annual` ($49.99), each with a 14-day free trial.
- Order: owner items 2 to 4, then a signed TestFlight build, sandbox purchase, restore and cancel on a real iPhone, then the flags.

---

# Update, 17 Dec 2026 (second pass)

Owner decisions today: **stay on Lovable hosting**, **website checkout stays on**, prices unchanged ($7.99, $49.99, 14-day trial). The Railway line is therefore not the production target; `main` is. Section 5, item 2 above is settled.

## 7. Commits

- `7dab6fd0e79bfabc5d8a701511f4b7e251c514af` on GitHub `main`: the first pass (confirmed through the GitHub API).
- `767d4d3` on `main`: Apple Health and phone reminders. It was saved automatically by Lovable under the title "Verified App Store & $109.99"; that title is not a description of its content and no $109.99 price exists anywhere.
- The commit that adds this section: the pop-up fix, package updates, the approval document and the read-only check script.

## 8. Reconciled in this pass

From the release candidate, unchanged unless noted:

- **Native bridge** (`src/components/native/NativeAppBridge.tsx`, `src/lib/native/*`): deep links, notification taps, the saved offline plan, sync of reminders on sign-in and sign-out.
- **Phone reminders** (`NativeRemindersCard`, `src/lib/native/reminders.ts`): shown in Profile inside the app when the local-notifications plugin is present; the website keeps web push.
- **Apple Health, on the phone** (`AppleHealthCard`, `src/hooks/use-apple-health.ts`, `src/lib/health/*`): connect, read-only, stored on the phone, tied to the account, deleted on Disconnect.
- Tests: `native-reminders` (15), `apple-health` (14 of 18), `apple-health-availability`.
- Everything is invisible in a normal browser; the website is unchanged.

**Not yet on `main`:** Apple Health changing the plan the phone shows (`src/lib/health/device-insights.ts` and its use in the dashboard and plan pages). It depends on the release candidate's rewrite of the plan timing (`schedule-core.ts`, `insights.ts`, `recommendations.ts`, `sleep-engine.ts`, Long Clock), which changes the times every web user sees. That port needs its own pass with the Playwright suite. The four tests that cover it were left out of `tests/apple-health.test.mjs` and are marked there. Also still only on the release candidate: the Home redesign and themes, AI model failover, the QA workflows, the Maestro flows.

Fixes found while testing:
- The "Meet your Companion" sheet and the AI permission dialog opened on top of each other; the dialog was unreachable for keyboard and screen-reader users. The sheet now waits for the dialog.
- The collapsed cookie chip no longer sits above sheets and dialogs (release candidate QA item R5).
- 13 indirect packages updated to versions with security fixes (`bun.lock` only).

## 9. Verified in this pass

| Check | Result |
|---|---|
| Unit tests | **586 pass, 0 fail, 15 skipped** (the 15 need a local PostgreSQL) |
| Build and typecheck | OK |
| Existing test account ("WGT Test", created 15 Nov) | Signs in; saved name and settings load |
| Scheduling and persistence | An event was added, was still there after a reload, was deleted, and stayed deleted. Only that one row was touched |
| AI Companion | Permission was asked before any AI use; after Allow, one typed question got a relevant spoken-style reply (HTTP 200) |
| Password recovery | Request accepted (HTTP 200), confirmation shown, the email service reports the message sent and the sending domain healthy. Opening the link from the inbox was not done |
| Backend security scan (quick) | No issues found |
| Database notices | 22 notices of 4 kinds, all older than this work (listed in `docs/OWNER-APPROVAL-2026-12.md`) |
| Package scan | 2 high and 4 moderate advisories remain, down from 40: `zod` 3 (fix is a major upgrade) and tools used only to preview emails |
| Live database | Two security changes from November were never applied. See `docs/OWNER-APPROVAL-2026-12.md` |

**Not verified:** creating a brand-new account end to end (it creates a real user that cannot be removed afterwards); live voice (needs a microphone, and is refused until database change B is applied); a real Stripe payment; anything on a physical iPhone.

## 10. The 19 failures in run 46210064600

Job 141189374213 is "Live read-only smoke (production)" of the `QA full` workflow on `codex/restpilot-preserve-first-claim` (`b3f60d8c`), 29 Nov 2026. It runs the release candidate's read-only Playwright checks in two browser sizes against restpilotai.com, and is marked informational in the workflow ("Production runs main via Lovable, not this branch"). The run log itself needs a GitHub sign-in and could not be read, so the checks were ported to `scripts/qa/readonly-smoke.py` and run again on 17 Dec:

| Target | Result | Failing checks |
|---|---|---|
| restpilotai.com (17 Aug build) | 75 of 89 pass, **14 fail** | per size: $99 on `/pricing`; lifetime wording on `/paywall`; lifetime at `/paywall?plan=lifetime`; price list includes $99; privacy policy date; robots.txt host; no "app preview" link |
| Lovable preview of `main` | 85 of 89 pass, 4 fail | per size: no "app preview" link; `sw.js` not served in the preview (it is on the published site) |

So 12 of today's 14 live failures are fixed on `main` and clear with a publish. The "app preview" check (2) tests a link that exists only on the Railway line; it should be dropped or rewritten for `main`. The gap between 19 and 14 could not be identified without the log.

## 11. StoreKit without RevenueCat

What exists today: `ios-app/ios/App/RestPilot.storekit` is a local test file for the simulator. It is not a purchase integration. All purchase code, in the app (`@revenuecat/purchases-capacitor` 9.2.2) and on `main` (`src/lib/entitlements/*`, the webhook, the pending tables), is written for RevenueCat.

Going without RevenueCat is possible and needs no paid service, but it is new development:

1. **In the app (Codex, Xcode):** a small Capacitor plugin on StoreKit 2, like `plugins/restpilot-health`: list the two products, buy, restore, report the signed transaction, pass the account id as `appAccountToken`.
2. **On the server (`main`):** verify Apple's signed transactions against Apple's certificate chain, receive App Store Server Notifications V2 at a new public address, and write the same `store_entitlements` rows. The table currently only accepts `provider = 'revenuecat'`, so change C would need a one-line adjustment before it is applied.
3. **Owner:** an In-App Purchase key from App Store Connect, stored as a secret.

Trade-off: RevenueCat is free up to $2,500 of tracked revenue a month and 1% of tracked revenue above that (revenuecat.com/pricing, read 17 Dec 2026), and the code for it is written and tested (172 tests). The direct route costs nothing but adds roughly the same amount of code again, plus a security review of the signature checks. Recommendation: start with RevenueCat on the free tier, since nothing is charged until revenue passes $2,500 a month; build the direct route only if that fee becomes a concern. This is the owner's decision; nothing was created.

## 12. For Codex, in order

1. Owner approves `docs/OWNER-APPROVAL-2026-12.md` (database changes A and B, then the publish).
2. After the publish, run `node scripts/post-publish-verify.mjs` and `python3 scripts/qa/readonly-smoke.py https://restpilotai.com`.
3. Keep `ios-app/` on `codex/restpilot-railway-migration` at `35b5def8` as the single copy. It needs no change for this pass: the web side it loads now has the bridge, reminders and Apple Health card it expects. Check `capacitor.config.json` still points at `https://restpilotai.com`.
4. Owner decides RevenueCat or direct StoreKit (§11), then the Apple setup, then database change C.
5. Signed TestFlight build; on a real iPhone: sign in, reminders permission and a reminder firing, Apple Health connect and disconnect, account deletion, the neutral purchase notice, then sandbox purchase, restore and cancel once purchases are on.
6. Port the Apple Health plan integration (§8) before App Review, since it is the strongest answer to guideline 4.2.


## 13. Update, 17 Dec 2026 06:30 UTC: database changes applied

Owner approval received ("A, B, C and publish"). Applied through the Lovable migration tool, byte for byte from the files named in `docs/OWNER-APPROVAL-2026-12.md`. The tool records them under `drizzle/migrations/` (`0000_lock_ai_daily_token_cap`, `0001_voice_session_ledger_and_budget_rpc_lockdown`, `0002_store_entitlements`); do not edit that folder by hand.

Checked on the live database after applying, with the existing test account (WGT Test) through the public API:

| Check | Result |
|---|---|
| `user_prefs_guard_ai_cap` trigger present | yes |
| Signed-in user sets `ai_daily_token_cap` to 9,999,999 | request accepted, value stays 15,000 |
| Signed-in user calls `has_ai_budget`, `claim_voice_session`, `apply_store_entitlement` | 403 permission denied, each |
| `claim_voice_session`, `end_voice_session`, `charge_voice_overage` exist, service role only | yes |
| `store_entitlements`: signed-in read | 200, own rows only (empty) |
| `store_entitlements`: signed-in insert, signed-out read | 403, 401 |
| `store_webhook_events`: signed-in read | 403 |
| `has_active_subscription` Stripe conditions | identical to the previous live definition, plus the App Store clause |
| Tests after the changes | 586 pass, 0 fail, 15 skipped |

Notes:

- C is applied, so `supabase/pending-migrations/20261115120000_store_entitlements.sql` is now a reference copy (a test reads it). Apple purchases stay off: `IAP_ENABLED` is unset. The owner later wrote "A and B and publish" and has been asked whether to keep C; if the answer is to remove it, a reversing migration drops the two empty tables and the function and restores the earlier `has_active_subscription`.
- If the direct StoreKit route (§11) is chosen, `store_entitlements.provider` and `store_webhook_events.provider` need their check widened in a new migration.
- Performance note from the database advisor: the `store_entitlements` read policy should use `(select auth.uid())`. Same access; fold it into the next approved migration.
- Not exercised: a live voice session end to end (the three functions exist and are locked, but no voice call was made).

### Deep security scan (finished 17 Dec 2026)

22 findings: 8 critical, 14 warnings. The 8 critical are four functions reported twice: `enqueue_email`, `read_email_batch`, `delete_email`, `move_to_dlq` can be run without signing in. Confirmed on the live database. Proposed fix D is in `docs/OWNER-APPROVAL-2026-12.md` and waits for the owner. It also covers the warnings on `rate_limit_hit` and `email_queue_dispatch`.

Warnings left open, for a later pass: checkout and billing-portal return links accept an outside address; `/api/public/contact` can email a caller-chosen recipient; calendar feed fetch can reach internal addresses; `/api/ai` accepts caller-supplied earlier assistant turns; `/api/tts-elevenlabs` and the lab Simli routes accept any voice or face id; unsubscribe tokens appear in a failure log; `has_role` lets a signed-in user test whether an account is staff; the transactional send route reveals who unsubscribed; a minted live-voice key stays usable after AI permission is withdrawn.


## 14. Update, 17 Dec 2026 06:30 UTC: C retired, fix D applied

**Change C is switched off again** (owner's answer: "Remove C"). `drizzle/migrations/0003_retire_store_entitlements.sql` restored `has_active_subscription` to the earlier definition (Stripe and lifetime only; compared with the pre-change text), dropped `apply_store_entitlement`, dropped the read policy and revoked every app role, including `service_role`, from `store_entitlements` and `store_webhook_events`. Both tables were empty. The project's permission setting blocks dropping tables, so the two tables remain as empty, closed shells with a `DEPRECATED` comment. §13's rows about C describe the state before this.

Consequence for the Apple work: `supabase/pending-migrations/20261115120000_store_entitlements.sql` can no longer be applied as written, because its `create table` statements would hit the existing shells. When the owner approves Apple purchases, write a new migration that re-adds the grants, the policy (with `(select auth.uid())`), `apply_store_entitlement` and the App Store clause in `has_active_subscription`; or drop the shells first once the owner allows breaking changes in Settings, Agent permissions. Until then the code path is unchanged: `IAP_ENABLED` is unset.

**Fix D is applied** (owner approved). `drizzle/migrations/0004_lock_email_queue_and_rate_limit_functions.sql` removed EXECUTE from `PUBLIC`, `anon` and `authenticated` on `enqueue_email`, `read_email_batch`, `delete_email`, `move_to_dlq`, `email_queue_dispatch` and `rate_limit_hit`; `service_role` keeps it.

| Check after D | Result |
|---|---|
| Signed-out call to `enqueue_email`, `rate_limit_hit`, `email_queue_dispatch` | 401, each |
| Signed-in (test account) call to the same three | 403, each |
| Function privileges on all six | `postgres` and `service_role` only |
| Password-reset request for the test account | accepted; `email_send_log` shows `recovery` pending then sent two seconds later |
| Tests | 586 pass, 0 fail, 15 skipped |

Not exercised after D: the request limiter on a live AI or voice call (it uses the service role, which keeps access). The deep scan has not been re-run, so its 8 critical findings still show in the Security view until the next scan.


## 15. Published, 17 Dec 2026

Owner approved the publish. `main` at `994549e` is on https://restpilotai.com, build `b-1797488938130`.

- `node scripts/post-publish-verify.mjs`: 24 PASS, 0 FAIL (was 12 FAIL on the Aug 17 build).
- `python3 scripts/qa/readonly-smoke.py https://restpilotai.com`: 87 of 89 pass; the 2 left are the "app preview" link checks that exist only on the Railway line.
- `/for-sale` 200; RevenueCat webhook 404 (purchases off).
- The 10 deep-scan findings closed by fix D are marked fixed; 12 warnings remain (§13).

Not rechecked on the live site after publishing: signed-in pages, a Companion reply, live voice, a real payment. They were checked in the preview against the same backend before the publish (§9), except live voice and payment, which were not exercised at all.
