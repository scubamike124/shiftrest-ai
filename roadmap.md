# Roadmap

- [x] Compare the release candidate (35b5def8) with the Lovable project
- [x] Apple subscription preparation on main (inert), website checkout kept on
- [x] Phone reminders, native bridge and on-phone Apple Health on main
- [x] Functional checks with the existing test account (events, Companion reply, password-reset request)
- [x] Identify the 19 production failures (run 46210064600) and reproduce them
- [x] Security checks: quick scan, database notices, package scan, live database review
- [x] Approval document: docs/OWNER-APPROVAL-2026-12.md
- [x] Codex handover: docs/HANDOVER-CODEX-2026-12.md
- [ ] Apply database changes A and B — waits on the owner's approval
- [ ] Publish to restpilotai.com — waits on the owner's approval, after A and B
- [ ] Database change C and Apple purchases — waits on the Apple setup and the RevenueCat-or-StoreKit decision
- [ ] Apple Health feeding the plan (needs the plan-timing port) — next development pass
- [ ] Home redesign, themes, AI failover from the release candidate — next development pass
- [ ] zod 4 upgrade — needs its own test pass
- [ ] Deep security scan — started, result pending
