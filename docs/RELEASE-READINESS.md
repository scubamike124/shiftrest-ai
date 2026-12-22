# RestPilot AI: release readiness for private TestFlight (22 Dec 2026)

Owner: White Glove / Claude (handed over end to end on restpilot-ai #20, 22 Dec 2026). Written from fresh clones.
**Verified** = a command was run in this session and its result is quoted. **Unverified** = read from code or a comment
and not executed, or it needs Apple, the production database, the Lovable publish or a physical iPhone.
Nothing was deployed, merged, published, signed or spent. No credential value was read.

This file is separate from the older `docs/restpilot-upgrade-2026-11/RELEASE-READINESS.md` (November web checklist).

## 1. Exact candidates

| Part | Candidate | Base | Verified this session |
|---|---|---|---|
| Web (what the app loads), `scubamike124/shiftrest-ai` | `e90f65e2` on `codex/storekit-cutover` | `main` `81c1e7b8`, 0 behind, 7 ahead | `tsc --noEmit` clean; `npm test` 736 node + 301 bun, 0 fail; `bun run build` exit 0 (1 m 30 s) |
| Native shell, `scubamike124/restpilot-ai` | `561eaa3` (tree `78ebb209c170b53fa537a640f92cc9d03bfb535b`) on `codex/restpilot-preflight` | release `5b01af21`, 0 behind, 5 ahead | 82 pinned-pipeline Python tests OK; 10 iOS config, offline-origin and URL-scheme tests pass |
| Signing pins, `scubamike124/amberai` draft PR #2410 (`64e5a37a`) | `ios-internal.yml` blob `36203846…`, `scripts/vault_testflight` tree `3c2b16a9…`, `ios-release` tree `5c53b8f8…` (unchanged) | registry values `2c0cba5c…` / `95411114…` | Object ids read from the 561eaa3 tree and the #2410 diff match; the workflow and scripts are the only two pins that move |
| Xcode input tree (Codex's compile-check target) | `ios-app` tree `80ee0a1a3961c9ad4e6a069967c865064205fe22` | | tree id matches |

Test evidence, all run here on the exact commits: web node `tests/*.test.mjs` 737 pass (736 + the new #4 regression test below), bun
suites 301 pass, 0 fail, 0 skipped. StoreKit, Apple IAP, entitlement, paywall and web-checkout node tests: 144 pass
(of which `storekit-direct` 8, including the migration test on a local PostgreSQL cluster, not skipped). `native-recognition` 9 pass.

## 2. Reconciliation

**Web.** `main` already contains every fix from shiftrest-ai PRs #99 to #117 (squash merges: sign-up and recovery, voice repairs,
#101 to #106, #109 spam note, #110 to #112 voice latency, #113 to #117 including the live-receipt reconciliation) and the
record of applied database changes 0006 and 0007. `git cherry` shows the Dec-21 `claude/*` and `codex/*` branches are all
squash-merged into `main`, so `e90f65e2` (= `main` + 7 StoreKit/native-recognition commits) contains all of them. Gaps, none merged:

| Item | State | Effect |
|---|---|---|
| PR #98 Apple Health readings kept in memory | Not in `main` or the candidate. Merges cleanly onto `e90f65e2`; with it merged, 26 Apple Health tests pass and `tsc` is clean (scratch merge, not pushed) | Today Health samples stay in WebView `localStorage` on the phone. Privacy hardening, not a blocker for private TestFlight |
| PR #72 iPhone privacy policy | Draft, must not publish before the iOS app ships | Required before any App Store review, not for private TestFlight |
| PRs #1, #3, #4, #21, #57, #63 | Superseded: `main` holds the #57/#63 port (`7dab6fd0`, inert), the durable-logging stream in `ai.ts`, and hosting stays on Lovable (17 Dec decision), so the Railway and direct-Stripe branches are obsolete | Close later; do not merge |
| Web publish | The app shell loads `restpilotai.com`, which is the Lovable publish of `main`. `e90f65e2` is on a `codex/*` branch and is **not live** until it is merged to `main` and the owner publishes | Every web-side repair (StoreKit restore UI, on-device transcript use, #112 voice path) reaches the phone only by that publish |

Live check (verified, read-only GET with the app user agent): `/pricing` 200 and `/paywall` 200 contain no `$n.nn` and no
`checkout.stripe.com`, so the pipeline's "Refuse web checkout in the native shell" step passes against the live site today.

**Native.** A build from `561eaa3` = release `5b01af21` (the run-8 build, TestFlight build 8) + five commits: on-device
recognition plugin `RestPilotRecognitionPlugin.swift` (355 lines, Owner-preflight staged), StoreKit 2 plugin
`RestPilotStoreKitPlugin.swift` (read and restore only), the certificate-before-transfer and cleanup-after-confirm workflow,
8-minute Mac cap and no upload-part retry (#20), and longer bounded dictation. It carries the URL scheme
`com.restpilotai.app`, the Health update purpose string (Apple error 90683), speech, camera, microphone, location and Health
purpose strings, the HealthKit entitlement, product ids `restpilot_monthly` / `restpilot_annual`, deployment target 13.0
(StoreKit plugin guarded to iOS 15). It contains no web code: `ios-app/www` is an offline stub and `server.url` is `https://restpilotai.com/`.
`restpilot-ai` `main` is not the release line: its 14 extra commits are the stale `src/` web mirror (already ported to shiftrest-ai),
docs and two workflow registrations, which `561eaa3` also has. The only iOS-affecting one, the URL scheme (`b8c8b7a`), is duplicated
by `11542cf` in `561eaa3`; `main` lacks the Health purpose string and the new plugins. Never build from `main`.

## 3. Defects

| Defect | Status | What is proven, what is not |
|---|---|---|
| restpilot-ai #20 certificate revoked before Apple finishes (ITMS-90721) | Fixed in `561eaa3`, needs pins #2410 merged | Verified: 82 offline tests incl. cleanup-after-confirm, receipt before transfer, no part retry, cost envelope. Unverified: a real run |
| #2 location Detect and "Los Angeles" save | Code fixed 16 Nov with 5 regression tests (`location-lookup.test.mjs`, passing) | External: independent device QA of both paths |
| #3 avatar and Aura/Pilot name | Original UI restored in #114 | External: visual check on the iPhone |
| #4 alarm from a bedtime/hydration question | Confirmed not reproducible on the candidate: the owner's exact utterance and four variants parse to `unknown`; explicit commands still propose an alarm. Regression test added (`companion-safety-router.test.mjs`, 14 pass). The test passes before and after because the router was already fixed | The alarm card still needs the user's confirmation |
| #107 email in Junk | Visible bilingual note shipped (#109, `spam-note.test.tsx`); the sender and DNS facts are in `docs/qa/EMAIL_DELIVERABILITY.md` | External only: the Lovable email domain shows Verified, DKIM selector and alignment, then an inbox-versus-Junk test of the owner's own inbox. Nothing in the repo can change DNS or reputation |
| #108 about 10 s to first speech | Landed (not device-proven): #110 endpointing and upload trim, #111, #112 device voice for the first sentence plus Flash-Lite streaming, candidate on-device transcript. See section 5 | External: physical iPhone with the new build |
| StoreKit purchase initiation | **Gap, not a defect to patch**: there is no buy path (section 4) | Owner decision |

## 4. StoreKit readiness

Proven by tests (verified): signed Apple transactions, V2 notifications and `getAllSubscriptionStatuses` are verified and bound to
the RestPilot bundle, app id 6849996668, the subscription group and the account's `appAccountToken`; ambiguous ownership, family
sharing, other products and foreign signatures are refused; grace is bounded; billing retry, expiry, revocation and upgrade confer
no access; Sandbox never writes a production snapshot; restore is the only caller of `AppStore.sync()`; the legacy RevenueCat
writer is inert under `IAP_PROVIDER=storekit2`; migration `0009_storekit2.sql` isolates owners, orders updates, denies
`anon`/`authenticated`, and aborts inside its transaction if any `live` row exists (the test, run on a local PostgreSQL cluster the harness starts, shows the legacy writer privilege
is untouched after the abort, i.e. rollback works). There is no down migration file: rollback is the transaction abort only.

**Not in the candidate:** the app cannot start a purchase. `RestPilotStoreKitPlugin` exposes `current` and `restore` only, and the
RevenueCat `purchase()` path exists only with a RevenueCat key and secrets, which direct mode (`directAppleEnabled`) excludes. HANDOVER §11 planned "list, buy, restore". A
TestFlight tester can therefore only see the plan, tap Restore ("No current RestPilot subscription was found") and verify a
Sandbox transaction ("Test subscription verified. Your live plan is unchanged"; Sandbox never confers Premium by design). Website
Stripe checkout stays on for new subscribers. Adding `purchase` (Swift plus paywall, `appAccountToken` = user id) is a product
decision for the owner and cannot be compiled or tested here.

Only Apple, Lovable or the production database can confirm (all unverified):

- [ ] App Store Connect: Paid Apps agreement active; group "RestPilot Premium" with `restpilot_monthly` ($7.99, 1 month) and
  `restpilot_annual` ($49.99, 1 year), 2-week free introductory offer, state Ready to Submit; product metadata and review screenshot.
  (The local `RestPilot.storekit` file has the same ids and prices; its group id 21500001 is local only.)
- [ ] An In-App Purchase API key (Issuer id, Key id, `.p8`) exists, and the numeric group id is known.
- [ ] Lovable Cloud secrets: `IAP_ENABLED=true`, `IAP_PROVIDER=storekit2`, `APPLE_STORE_ENVIRONMENT` (`Sandbox` for TestFlight),
  `APPLE_STORE_GROUP_ID`, `APPLE_STORE_ISSUER_ID`, `APPLE_STORE_KEY_ID`, `APPLE_STORE_PRIVATE_KEY`, `APPLE_STORE_ROOTS_BASE64`;
  `IAP_HONOR_SANDBOX` must stay unset. Owner secrets only, through Amber; none was read.
- [ ] `VITE_STOREKIT_RESTORE="true"` reaches the **published** bundle. Commit `92e27794` records that a flag kept only in
  `.env.production` did not reach the published site; `.env.production` has no such line and `directAppleEnabled()` has no
  code default. After the publish, search the live bundle for the flag, or the Restore button will never appear.
- [ ] Migration 0009 applied in production. Production is on 0008 (`81c1e7b8`). The repo route is `drizzle-kit` with
  `LOVABLE_DB_MIGRATION_URL`, a production connection that this session does not have. Order: confirm `live_rows = 0` with
  `scripts/verify-storekit-cutover.sql` first (read-only), apply, run the same script again (expect `apple_writer` true,
  `legacy_writer` false, `anonymous_writer` and `customer_writer` false, `isolated` true).
- [ ] Apple App Store Server Notifications V2 URL for `/api/public/iap/apple` registered for Sandbox and Production.
- [ ] Device: Restore with a Sandbox Apple Account; the store-changed event after a Sandbox change.

## 5. Voice latency, issue #108 (code-level findings)

The timing model (`voice-timing.ts`) measures from the last voiced audio to the first reply sound, so endpointing counts.
Contributors on the cloud path, in order:

1. **Quiet window 1.5 s (1.8 s for utterances under 1.5 s), up to 2.2 s for speakers with long pauses** (`endpointing.ts`; 2200 is
   passed as the ceiling in `companion.tsx` and `native-recognition.ts`). It was raised from 1.0 s because iPhone users pause
   mid-sentence. With it, a 2 to 3 s total leaves 0.5 to 1.5 s for upload, speech-to-text, first model token and a TTS clip.
2. **Cloud speech-to-text round trip.** Upload is already 16 kHz trimmed WAV. `/api/stt` still awaits `recordAIUsage` and the
   budget-hold release before it answers (the `usage` part of `Server-Timing`).
3. **Server preamble per call**: `/api/ai` runs sign-in check, consent, rate limit and budget hold in sequence (profile read is
   already overlapped); `/api/tts` the same, per chunk; the TTS clip is received whole before it is decoded.
4. **First sentence**: needs the next sentence's first character or `finish_reason: stop`; the prompt asks for a 5 to 10 word lead.

Already fixed in `main`: adaptive endpointing and trim (#110), Flash-Lite with low reasoning and 180 tokens for microphone turns,
overlapped profile read (#111, #112), first sentence spoken by the device voice immediately, and in `e90f65e2` on-device final
transcripts (no upload and no cloud STT) when the new native plugin is present. The owner's "about 10 s" was measured after #111
on build 8, which has neither the on-device recognizer nor the #112 path published. **A 2 to 3 s result is only reachable with
the new native build plus the web publish.** The accounting awaits in item 2 and the sequential checks in item 3 were not changed:
the budget hold, usage write and rate limit protect the spend caps, the edge runtime drops work started after the response
(see the comment in `ai.ts`), and no local test can show a gain without device timings, so they are left until the device
readout names them as the largest stage. LiveKit remains contingency only. Measure with `/companion?voiceDebug=1` (or a long
press on the voice status line): per-stage numbers, p50 and p95 over the last 20 turns, no audio or text.

## 6. TestFlight steps through White Glove (read from the pinned workflow)

Registry entry `restpilot`: repository `scubamike124/restpilot-ai`, ref `refs/heads/release/restpilot-ios-internal`, workflow
`.github/workflows/ios-internal.yml`, actor `scubamike124` (id 289844971), `routineAuto`, first attempt only (`run_attempt == 1`), no typed input.

1. **Merge amberai #2410** and deploy the registry (one ready CI run, about $0.20 to $0.30; the coordinator or owner only).
   Until then the registry holds the old pins and Amber refuses the new workflow blob.
2. **Web**: merge `e90f65e2` to `shiftrest-ai` `main` and Publish in Lovable (owner only). Apply migration 0009 and the secrets
   in section 4 only when the Apple items are ready; the candidate is inert without them.
3. **Preflight push**: fast-forward `release/restpilot-ios-internal` (`5b01af21`, an ancestor) to `561eaa3`. The commit carries
   `.asc-status-request` = `preflight`, so only the Linux `inspect` job runs: Fastlane source inspection, version read, the live
   pricing check, the long-lived-key check and the offline tests. No OIDC token, no Apple call.
4. Optional: change the marker to `apple-check` (Linux, adds the `identity` job: Amber's read-only evidence of the App Store
   Connect record, the Owner group and its one tester).
5. **Build**: a next commit that deletes `.asc-status-request` (marker absent = `internal`). Jobs: `inspect`, `identity`,
   `sign` (macos-15, newest Xcode 26, 8-minute cap: requests the White Glove authorization in the same call, issues a one-run
   certificate and profile, seals the signer, `npm ci`, `cap sync ios`, Fastlane `archive_internal`, signature check) and
   `upload` (re-reads the certificate, uploads once, confirms processing up to 22 minutes, **then** removes the run's
   certificate and profile, then closes the grant). Build number = run number, version = `MARKETING_VERSION` 1.0.0, only the
   private Owner group receives it. Never re-run: a failure needs a new commit and a reconciliation of the recorded ids.
6. Open TestFlight on the Owner's iPhone, accept the invitation if shown, install, run section 7.

The two Swift plugins have never been compiled by Xcode (no Mac here; Codex reported no compile either). Step 5 is therefore also
the first compile; see the cost note for why a separate compile-only workflow is not worth building.

## 7. Physical-iPhone acceptance (mandatory; nothing here is verified yet)

Record only results, never transcripts, codes or addresses.

- **Install and first run**: A TestFlight build newer than build 8 installs, launches to the real app (not the offline page), status bar and
  home indicator clear, About shows version 1.0.0.
- **Auth**: new sign-up shows the code screen with the Spam/Junk note, email arrives (record Inbox or Junk), code accepted; sign
  out and in; password recovery link returns into the installed app (URL scheme), after one tap; Sign in with Apple and Google stay in the shell.
- **Permissions**: microphone and speech recognition each prompted once with the new purpose text, denial is handled with an
  honest message and typed fallback; location, Health (Connect only after the tap), camera only for "Take Photo"; AI data-sharing
  consent appears before any AI or voice use.
- **Privacy**: AI sharing off means no AI request and the device voice only; Health data is read-only and stays on the phone;
  account export and delete work; no tracking prompt.
- **Subscription**: `/pricing` and `/paywall` show no prices and no website link; the plan card reads correctly for a free and a
  website-subscribed account; Restore shows the honest empty result; after section 4 is complete, a Sandbox transaction shows the
  Sandbox message and leaves the plan unchanged. The app cannot buy (section 4).
- **Offline**: airplane mode shows the offline page and recovers on reconnect; the saved plan is readable.
- **Voice latency**: with `?voiceDebug=1`, 10 turns each of tap-to-talk and hands-free on cellular and Wi-Fi, first turn and
  follow-ups; write the median and worst time to first sound and the largest stage (target 2 to 3 s; with the on-device recognizer the
  "Speech to text" stage should be near zero). Interrupting speech stops it; a crisis phrase shows the crisis card and is never sent to the AI.
- **Alarm (#4)**: ask "What time should I go to bed if I wake up at 6 AM and want to be hydrated?": a spoken and written answer,
  no alarm card. Then "Set an alarm for 6 AM": a card that needs your confirmation, nothing saved before.
- **Location (#2)**: Detect and a typed "Los Angeles" both save; Companion avatar and name consistent on every surface (#3).

## 8. Exact finite costs

Rates used by the pipeline's own test: macOS $0.062 per minute, Linux $0.006 per minute.

| Step | Cost |
|---|---|
| Merge #2410 (one ready amberai CI run) | about $0.20 to $0.30 (stated on #20; not re-measured here) |
| This branch's push and draft PR | $0: the repository's only workflows are `main-checks` (push or PR **to `main`**) and `post-publish-verify` (dispatch); the PR targets `codex/storekit-cutover`, so nothing runs |
| restpilot-ai preflight or apple-check push | Linux only, observed `inspect` 77 s, `identity` 10 s: under $0.02 |
| One private build, hard ceiling | 8 macOS + 52 Linux minutes = $0.808 (`test_one_attempt_cost_envelope` caps it at $0.90) |
| One private build, expected | run 8 (`5b01af21`, read from the Actions API job timings): `sign` 125 s (3 billed Mac minutes, $0.19) + about 7 Linux minutes ($0.04) = about $0.23 |
| Separate Xcode compile-only run | Not recommended. A compile failure in the real run stops at the archive step before upload and costs the same 2 to 3 Mac minutes (about $0.19). A new compile-only workflow would add a push-triggered workflow (needs owner approval) and cost the same, capped at 10 minutes = $0.62 |

Total ceiling for pins and one build: about $1.11 (expected about $0.50). It exceeds the roughly $0.16 reported as remaining under
the cap, so nothing paid starts without the owner's number.

## 9. What still needs someone else

Owner or coordinator: the #2410 merge and Amber deploy, the web merge and Lovable Publish, Apple App Store Connect items,
Lovable secrets, the production database connection for 0009, DNS and provider checks for #107, the decision on in-app purchase
initiation, the release-branch push (actor `scubamike124`), and every physical-iPhone result.

## 10. Independent verification lane (22 Dec 2026, branch `claude/rp-verify-fixes`)

Verified by running (fresh clone at `aafe13b`, on top of `e90f65e2`): `tsc --noEmit` clean; node `tests/*.test.mjs` 752 pass (737 + 15 new
probes), bun voice, speech, auth, consent suites 301 pass plus 16 new intent probes, 0 fail, 0 skipped. Nothing was deployed, signed, spent or
written to production; the live site was read with plain GETs only.

Defects fixed, each with a test that fails before and passes after (the two page-level tests assert the wiring in `companion.tsx` and
`StoreKitRestore.tsx`; the page itself cannot be rendered offline):

1. **Empty reply stream = blank bubble and silence.** A reply that ends with HTTP 200 and no text (reasoning exhausted the 180-token budget, a
   filtered answer) left an empty assistant bubble, nothing spoken, and hands-free kept listening. Now `companion.tsx` shows and speaks
   `EMPTY_REPLY_MESSAGE`, raises a toast, counts `voice_turn_failed`, and ends hands-free through the existing failed-reply path.
2. **Restore blamed the subscription for a server state.** Any non-200 from `/api/storekit` read "We couldn't verify this subscription ...
   Contact support". While the Apple secrets are not set the route answers 404, so the first TestFlight tester sees that. The message now
   follows the status (404/503 not available yet, 429 wait, 401 sign in again, otherwise the old text).

Found, not changed (needs Swift or an owner decision):

- Cancelling Apple's sign-in sheet during Restore makes `AppStore.sync()` throw `userCancelled`; the plugin rejects with the same text as a
  failure, so the web shows the "couldn't verify" message. Mapping `StoreKitError.userCancelled` to `resolve(["empty": true])` would fix it;
  Xcode is needed to compile it.
- `VITE_STOREKIT_RESTORE` is in no committed env file and `directAppleEnabled()` has no default, so the Restore UI appears only if the Lovable
  publish sets it (section 4). The live bundle (checked 22 Dec) holds no `RestPilotStoreKit` string at all: the candidate is not published.
- The live `/pricing` and `/paywall` HTML is a client-rendered "Loading" shell for every user agent, so a scan of that HTML for prices passes
  trivially. The real rule is the client check in the published chunk (`pricing-*.js` routes the app to `AppSubscriptionScreen`).
