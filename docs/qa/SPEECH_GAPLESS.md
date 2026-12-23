# Companion speech: no silence between sentences

Owner report (TestFlight): when Lisa speaks there are about 3 to 4 seconds of silence between sentences.

## Root causes (all in the playback layer)

Measured on a simulated clock (`tests/speech-gapless.test.mjs`, a faithful port of the old code against a fake provider). Provider latency per request is the variable; speech runs at ~14 chars/s.

| Cause                                                                                                                                                                                                                                                                                                | Where (before)                                                           | Effect                                                   |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------ | -------------------------------------------------------- |
| Streaming flush only fires when the FIRST sentence in the buffer is already >= 220 chars (`m.index + m[0].length < MIN_FLUSH_CHARS` returns every time). Ordinary short sentences never flush, so nothing is spoken until the whole LLM reply has arrived.                                           | `routes/companion.tsx` `flushReady()`                                    | first audio = whole LLM stream + one TTS request         |
| After the stream ends, `flushReady(true)` enqueues every sentence synchronously, but `drainQueue()` has already started sentence 1 with an empty queue, so sentence 2 is never prefetched. `playOnce()` only reads the cache, it does not join an in-flight prefetch, so it issues a second request. | `lib/companion/speak.ts` `drainQueue()` / `prefetchTts()` / `playOnce()` | gap 1 = a full provider round trip                       |
| Prefetch depth is 1 (only the chunk right behind the current one), and runs only while the current chunk plays. Sentences shorter than the provider latency leave a gap each time.                                                                                                                   | same                                                                     | a gap whenever audio < latency (3.65 s at 3.5 s latency) |
| One `<audio>` element, `src` swap + `await ensureContextRunning()` + `play()` between sentences.                                                                                                                                                                                                     | `playOnce()`                                                             | ~150 ms handoff (assumed in the sim)                     |
| Default provider is OpenAI `gpt-4o-mini-tts` through the gateway (`getTtsProvider()` defaults to "openai"), the slowest path, and the ElevenLabs 2.5 s first-byte watchdog adds 2.5 s before falling back.                                                                                           | `renderer-pref.ts`, `speak.ts`                                           | request latency is routinely 1.5 to 4 s                  |
| `/api/tts` answers provider failures with HTTP 200 + JSON; the old client treated `resp.ok` as audio.                                                                                                                                                                                                | `routes/api/tts.ts` + `playOnce()`                                       | corrupt-audio "playback_error" instead of skipping       |

Simulation (7-sentence reply, ~620 chars, LLM streams in 3.8 s):

|                       | first audio                       | gaps between sentences                 |
| --------------------- | --------------------------------- | -------------------------------------- |
| before, 1.5 s/request | 5.4 s (after the stream finished) | 1650, 150 x 6 ms                       |
| after, 1.5 s/request  | 2.0 s (stream still running)      | 0 x 6 ms                               |
| before, 3.5 s/request | n/a                               | 3650, 150, 150, 3650, 150, 150, 150 ms |
| after, 3.5 s/request  |                                   | 0 x 6 ms                               |

## The fix

- `lib/companion/speech-chunker.ts`: sentence chunking (DateWise `SpeechText` rules: boundary only once the next sentence's first character arrived; not in "3.5", "Dr.", "e.g.", list numbers; clause split for long sentences). First chunk <= 70 chars (a first sentence at most 12 chars over is kept whole, never a few-word tail) and released as soon as it is final; later chunks one sentence each, tiny ones merged. No regex look-behind (iOS < 16.4).
- `lib/companion/speech-scheduler.ts`: pipelined requests (lookahead 2, max 2 in flight), ordered hand-off, per-request timeout (15 s) with one retry, skip of a chunk still missing after 9 s of silence, cancel on stop. Pure and injected, so it is tested on a fake clock.
- `lib/companion/speech-cache.ts`: LRU plus in-flight join (a repeated or already-requested sentence is never fetched twice).
- `lib/companion/speak.ts`: decoded `AudioBuffer`s are scheduled back to back with `source.start(when)` on the existing AudioContext, through the same Gain -> soft clip -> analyser graph (loudness, lip-sync meter and the OpenAI attenuation are unchanged). Falls back to the old single `<audio>` element when the context cannot run or a clip cannot be decoded. `speak()` and `speakQueued()` keep their signatures; `speakQueued` now chunks long text itself (`preChunked` for callers that already did).
- `routes/companion.tsx`: the streaming loop feeds `StreamingChunker` instead of the 220-char flush.

Provider chain and failures (combined with the voice-unavailable fix): `requestSpeech()` calls `fetchSpeechAudio()` from `tts-fetch.ts` (classified reasons, cool-down; a provider in cool-down is never called; ElevenLabs only runs for users who chose it, then OpenAI is its fallback, and the default chain is OpenAI -> device voice). A chunk no provider could speak (all failed, or still missing after 12 s of silence) is handed to `speakOnDevice()` in its place through the scheduler's `recover` hook, in order with the other chunks, instead of being skipped. The per-cause statuses (`autoplay_blocked`, `playback_error`, `tts_<cause>`) are unchanged.

Not changed: provider choice, voices, prosody presets, pricing, design.

## shiftrest-ai specifics (production repo; ported from restpilot-ai PR #16 + #18)

- Every TTS request goes through `aiFetchBackground()` (AI-consent gate, Guideline 5.1.2(i)). Without permission nothing is sent to a provider: the failure is classified `consent` (no cool-down, the other provider is not tried) and the chunk is spoken by the on-device voice, which sends nothing anywhere.
- `/api/tts` provider failures are `503` (credits, busy) or `502` (not configured, unavailable) with `x-tts-reason` and an `ai_provider_*` `code`, the same contract as `/api/tts-elevenlabs`. They are never `402`/`429`, which belong to the user's own allowance and per-minute limit (`src/lib/ai/refusal.ts`). A `429` with code `daily_limit` is classified `allowance` ("You've used your AI allowance"), not as provider credits.
- Budget gate, rate limit and usage debit in the routes are untouched: a failed provider call or a non-audio 200 debits nothing, a served request debits once.
- Dropped from `speak.ts`: the `MediaSource` first-byte streaming path, the one-deep `prefetchTts()`, and the session latch `elevenLabsBlocked` (which also overwrote the user's saved provider with `setTtsProvider("openai")` after one failure). They are replaced by 2-ahead pipelining, whole-clip decode and a per-provider cool-down; the user's saved choice is never changed by a failure.

## Device test plan (needs a real iPhone, TestFlight build)

Audio output, the silent switch and WKWebView autoplay cannot be verified off device.

1. Fresh install, tap the avatar once, say or type "give me a tip for sleeping better". Expect the first words within ~2 to 3 s of the end of the reply stream and no audible hole between sentences. Repeat 5 times on Wi-Fi and 3 times on cellular.
2. Same with Settings > Companion > Voice set to each provider (OpenAI default, ElevenLabs).
3. Long reply (ask for a 5-step plan): no gap at paragraph/list boundaries beyond a short breath.
4. Barge-in: tap Stop / mic tap mid-reply: sound stops within ~100 ms and does not resume; start a new reply immediately: old sentences never leak in.
5. Background the app mid-reply and return; lock/unlock; take a phone call mid-reply: audio recovers on the next reply (no stuck "speaking" avatar).
6. Silent switch ON and OFF; AirPods connect/disconnect mid-reply; volume at 30% and 100%: loudness identical sentence to sentence and to the greeting.
7. Airplane-mode flicker mid-reply: one sentence is skipped, the rest continue; no permanent "Voice unavailable" banner from a single skipped sentence.
8. Greeting (first tap) and manual "replay" of an old message still speak; Briefing player (dashboard) and Pilot read-aloud still speak.
9. Lip-sync: the avatar mouth moves with the audio and rests in the gaps.
10. Debug HUD / console: look for `[speak] decodeAudioData failed` (should not appear), and for `ElevenLabs stalled` (explains any residual first-sentence delay).
