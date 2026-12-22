# RestPilot web release, 22 December 2026

One consolidated web release (website and the web content the existing TestFlight app loads). No native build, no SQL, no limit or role changes.

## What changes for customers

- **Opening Home spends nothing.** The five Home AI cards only ask the AI when you tap Refresh. Their last result stays on screen with its age, saved separately for each account.
- **An AI allowance meter** (Companion and Settings) reads the real server-side number, shows "checking" instead of an old number, and shows "AI allowance: used up for now" with when more frees up.
- **Clear refusals.** When the allowance is used up the message says "More frees up at 4:35 PM (about 2 h 10 m)" in your time zone. The allowance is a rolling 24 hours: it frees up gradually, not at midnight.
- **Hands-free stops cleanly when the allowance is used up**: the loop ends with no second "something went wrong" message, the microphone is released (the recording indicator goes off), nothing is spoken for the refusal and the paid voice is not requested again.
- **Faster, cheaper voice.** The "one moment" filler is now a late cue spoken by the phone's own voice only if the reply is more than 2.5 s late (free, no network). The opening greeting uses the paid voice at most once per day per account (the phone's voice otherwise). The usage record is written after the reply starts, not before it. A "Voice timing" panel (open with `?voiceDebug=1` or a 1.5 s long press on the voice status line) shows the time to first sound per turn, median and worst.
- A reply that finishes with no text no longer leaves a blank bubble and silence: it shows and says a short fallback.
- The allowance meter groups the re-reads that follow a spoken reply into one quick read and one later read (at most about 6 a minute), instead of three reads per audio chunk.
- Alarm announcements and the "no answer" fallback line are read by the phone's own voice, so they never spend allowance; the fallback shows one notice (the chat line).
- Nothing AI-derived is shared between accounts on one device: the cached Home cards, the Companion action history and the tab's right-now/whisper entries are per account and removed on sign-out or account change, and a refusal's cool-down does not carry over to the next account.
- Backend: the usage record insert is retried once if it fails (the retry is confirmed against the database, and its wait is capped at 2 s), then one structured error is logged and the hold expires by itself.

## What did not change

Allowance limits (15,000 default, 500,000 subscribed, unlimited tester/admin roles), `ai_remaining`, `reserve_ai_budget`, SQL migrations, auth, StoreKit/purchases, pricing. Automatic paid generation stays off. A guard test lists every client file that can reach a paid route.

## Publication step

In Lovable: **Publish** (Share, then Publish, then Update). The existing TestFlight app loads the published site, so no new build is needed.

Verification point: the usage insert is no longer awaited. It is kept alive after the response only when `keepAlive` registers it with `waitUntil`, which happens only when `request.runtime.cloudflare` is set (true for the Cloudflare module preset). Confirm after publishing that a voice turn leaves its `ai_log` row (see the checklist).

## Post-publication verification (plain GETs, no sign-in)

1. `GET https://restpilotai.com/` and note the script URLs under `/assets/` (also `/companion` for its chunk).
2. Download those JS files and grep for these markers (all present in the local build of this release):
   - `Tap refresh` (Home cards no longer auto-ask)
   - `AI allowance` and `used up for now` (meter)
   - `next_free_at` and `More frees up at` (refusal copy)
   - `Voice timing` (timing panel title)
   - `Let me think about that` (late-cue module) and `neural-greeting-day` (per-account greeting)
   - `rp:ai-used` (meter refresh event)
3. A bundle without them is the old version: re-publish and clear the app's cache (force close, reopen).
4. After one signed-in voice turn, the meter changes and an `ai_log` row exists for it (Amber can check).

## On-device test script (hands-free)

Use a plain capped account on the iPhone with the existing TestFlight app, on the published site, volume up. Open Companion with `?voiceDebug=1` (or long-press the voice status line for 1.5 s) so the "Voice timing" panel is visible.

1. Note the allowance meter. Open Home once: it must not change.
2. **10 tap turns**: tap the mic, ask a short question, listen. Write down for each turn whether a reply was audible and the "first sound" time.
3. **5 hands-free follow-ups**: start hands-free, then speak five follow-ups without touching the phone. Record each the same way.
4. Read median and worst from the panel.
5. Stop hands-free: the orange mic indicator must go off.
6. Optional, with an account at its limit: speak once; expect exactly one allowance message with the next-free time, nothing spoken, hands-free ended, mic indicator off, and the meter showing "used up for now".

Pass: ten of ten replies audible; median first sound at most 3 s with each turn's delay recorded; mic indicator off after stop; exactly one allowance message on refusal; the meter matches the server after each turn.
