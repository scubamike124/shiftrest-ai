# Browser voice harness

Runs the real Companion page (`src/routes/companion.tsx`) in Chromium with a fake microphone and
local stand-ins for speech to text, the AI reply and text to speech. No paid request is made, no
account is used and no customer data is involved.

## What it is

- `build.ts` bundles the page with `bun` (no Vite, no server build). Sign-in, the database and the
  router are replaced by small stand-ins (`stubs/`); packages that are not installed for the harness
  (three.js, the server-side pieces) are replaced by an empty stand-in.
- `gen-audio.py` writes synthetic, speech-like WAV loops (no recordings of people) that Chromium's
  fake microphone plays, and `ffmpeg` writes short tone clips used as reply audio.
- `lib.mjs` starts a local server that answers `/api/stt`, `/api/ai` and `/api/tts` (mp3 clips or
  streamed PCM) with fixed delays, and can fail or hang on request.
- `run.mjs` drives the page with Playwright and prints one `RESULT <scenario> PASS|FAIL {...}` line
  per scenario. Stage timings come from the page's own timing store (`voice-timing.ts`).

## Run it

```sh
cd tests/browser-voice
bun install                                  # about 80 MB, only the packages in package.json here
mkdir -p out && python3 gen-audio.py out
for d in 1 2 3 4 6 8; do ffmpeg -loglevel error -y -f lavfi -i "sine=frequency=220:duration=$d" -ac 1 -ar 24000 -b:a 48k out/tone-$d.mp3; done
cd ../..
bun tests/browser-voice/build.ts             # -> tests/browser-voice/out/bundle.js
node tests/browser-voice/run.mjs all --parallel 4 --wait 36000
node tests/browser-voice/run.mjs latency-tap --turns 12      # alone, for clean numbers
```

Playwright is imported as `playwright`; set `PLAYWRIGHT_MODULE` to the path of its `index.mjs` when it is
installed globally (for example `PLAYWRIGHT_MODULE=$(npm root -g)/playwright/index.mjs`).
`--pcm 0` makes the stand-in answer mp3 only (a gateway that does not serve raw PCM).
`bun tests/browser-voice/build.ts <other checkout> tests/browser-voice/out-old` and
`--bundle out-old` run the same scenarios against older code for a before/after comparison.

## Scenarios

| Name | What it checks |
|------|----------------|
| `conversation` | One session: two tap turns, an interruption, a failed transcription and the retry, a typed message, three hands-free turns and Stop; no sentence spoken twice, no two replies at once |
| `latency-tap`, `latency-handsfree` | Per-stage time from the user's last word to the first reply sound (median, p90) |
| `whole-answers` | Answers of 30 s in a row, by tap and hands-free, with slow and stalling delivery: each is heard to its end |
| `cut` | An answer that reaches the length limit ends with one plain line, read and heard |
| `release` | Companion Mode off: the microphone kept after a talk is shown and can be turned off |
| `trace` | One turn with every page mark and every stand-in request on one clock |
| `denied` | Microphone refused, then allowed: "Tap to talk" works again |
| `silence` | A tap with no words ends by itself, says so, and the mic is ready again |
| `taps` | Quick repeated taps upload nothing and send nothing to the AI |
| `barge` | A tap during a spoken reply stops it and listens |
| `pause` | A sentence with a 1.3 s pause arrives as one recording |
| `think` | 6 s of thinking, then 11 s of speech: the whole sentence is recorded |
| `long` | 19 s of speech: exactly the 15 s limit is sent |
| `fail-stt`, `fail-ai`, `fail-tts` | A service error once; the next turn works |
| `hang-stt`, `hang-ai`, `hang-tts` | A service that never answers; the page frees itself and the next turn works |
| `stall-tts` | The voice answer starts arriving and then stops: the reply ends by itself and the next turn works |
| `hidden` | The app goes to the background while listening: nothing is uploaded, the next turn works |
| `interrupted` | The audio context is suspended mid-reply: the page settles and the next turn works |
| `audio-session` | For a build with `src/lib/voice/audio-session.ts`: when the page would set `navigator.audioSession.type` (a recording stand-in; the API exists only in WebKit) |

## Limits

Chromium is not Safari. Audio output, the iPhone audio session (silent switch, Bluetooth, calls),
the system permission dialogs and real service times can only be checked on a phone.
