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
