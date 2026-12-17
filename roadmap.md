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
- [ ] Home redesign, themes, AI failover from the release candidate — next development pass
- [ ] zod 4 upgrade — needs its own test pass
- [x] Deep security scan: 8 critical (email queue, fix D), 14 warnings listed in the handover §13

## Final pass (owner, 17 Dec 06:35 UTC)
- [x] 12 deep-scan warnings: 8 fixed, 4 accepted with reasons (handover §16.2)
- [x] Website checkout restored on the live site and guarded by a live check
- [x] Signed-in checks on the published site
- [x] Companion, tap-to-talk and spoken replies checked live
- [x] Two-way live voice: owner decided to keep it off for now
- [x] Apple Health feeding the recovery plan, existing scheduling unchanged
- [x] Live checkout opened for both plans without paying
- [x] Final Codex handover: §16 (White Glove, 20-profile matrix, TestFlight)
- [ ] Owner to confirm the proposed 20-profile matrix
- [ ] Apple purchases — waits on the purchase-provider decision and a fresh App Store tables change
