# Roadmap

- [x] Compare the release candidate (35b5def8) with the Lovable project
- [x] Apple subscription preparation on main (inert), website checkout kept on
- [x] Phone reminders, native bridge and on-phone Apple Health on main
- [x] Functional checks with the existing test account (events, Companion reply, password-reset request)
- [x] Identify the 19 production failures (run 46210064600) and reproduce them
- [x] Security checks: quick scan, database notices, package scan, live database review
- [x] Approval document: docs/OWNER-APPROVAL-2026-12.md
- [x] Codex handover: docs/HANDOVER-CODEX-2026-12.md
- [x] Apply and check database changes A and B (owner approved 17 Dec)
- [x] Published to restpilotai.com; post-publish checks 24/24 and 87/89
- [x] Change C switched off again at the owner's request (empty closed tables remain; deleting them needs the owner to allow breaking database changes)
- [x] Fix D applied and checked: email queue and request-limit helpers backend-only
- [ ] Apple purchases, including a fresh App Store tables migration (handover §14) — waits on the Apple setup and the RevenueCat-or-StoreKit decision
- [ ] Apple Health feeding the plan (needs the plan-timing port) — next development pass
- [ ] Home redesign, themes, AI failover from the release candidate — next development pass
- [ ] zod 4 upgrade — needs its own test pass
- [x] Deep security scan: 8 critical (email queue, fix D), 14 warnings listed in the handover §13
- [ ] Deep-scan warnings (return links, contact recipient, calendar feed fetch, voice ids) — next development pass

## Final pass (owner, 17 Dec 06:35 UTC)
- [ ] Resolve the 12 deep-scan warnings where applicable
- [ ] Signed-in checks on the published site
- [ ] Live Companion and voice check with the test account
- [ ] Apple Health feeding the recovery plan, existing scheduling unchanged
- [ ] Subscription access and checkout check without a real charge
- [ ] Final Codex handover: White Glove, 20-profile mobile testing, TestFlight
- [ ] Publish the checkout fix and this pass's security fixes (owner approved 17 Dec 06:49), then re-check the live Upgrade page
