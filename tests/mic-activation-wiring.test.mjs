// Wiring checks (source level) for the first-tap microphone activation fixes. The behaviour itself
// is unit-tested in tests/mic-activation.test.ts; these make sure the page and the playback module
// stay connected to it. Not a phone test.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const page = readFileSync("src/routes/companion.tsx", "utf8");
const speak = readFileSync("src/lib/companion/speak.ts", "utf8");
const rec = readFileSync("src/lib/voice/useMicRecorder.ts", "utf8");
const panel = readFileSync("src/components/companion/VoiceTimingReadout.tsx", "utf8");

test("recorder and reply playback use the SAME shared AudioContext", () => {
  assert.match(speak, /getSharedAudioContext\(\)/);
  assert.doesNotMatch(speak, /levelCtx = new AC\(\)/);
  assert.match(rec, /getSharedAudioContext\(\)/);
  assert.doesNotMatch(rec, /new Ctx\(\)/);
});

test("the recorder never closes the shared context (playback needs it)", () => {
  assert.doesNotMatch(rec, /ctxRef\.current\?\.close\(\)/);
  assert.doesNotMatch(rec, /\.close\(\)/);
});

test("start() unlocks the context and asks for the microphone before its first await", () => {
  const start = rec.slice(rec.indexOf("const start = useCallback("));
  const firstAwait = start.indexOf("await ");
  const unlock = start.indexOf("unlockContextSync()");
  const gum = start.indexOf("ensureStream()");
  assert.ok(unlock > 0 && gum > 0 && firstAwait > 0);
  assert.ok(unlock < firstAwait, "context created + resumed before any await");
  assert.ok(gum < firstAwait, "getUserMedia requested before any await");
  assert.ok(unlock < gum, "context unlocked before getUserMedia");
});

test("'listening' is set by the first audio frame, not when the graph is connected", () => {
  const afterConnect = rec.slice(rec.indexOf("src.connect(proc)"));
  assert.doesNotMatch(afterConnect.slice(0, afterConnect.indexOf("await firstFrame")), /setMicState\("listening"\)/);
  assert.match(rec, /if \(!gotFrame\) \{\s*gotFrame = true;\s*setMicState\("listening"\);/);
});

test("the first-gesture audio unlock listens to pointerdown, touchend and click until it works", () => {
  assert.match(page, /\["pointerdown", "touchend", "click"\] as const/);
  assert.match(page, /isVoicePlaybackUnlocked\(\)/);
});

test("hands-free: an interrupted reopen shows 'Tap to continue hands-free'; Stop still stops", () => {
  assert.match(page, /onNeedsTap: \(\) => \{\s*setHandsFreeNeedsTap\(true\)/);
  assert.match(page, /Tap to continue hands-free/);
  assert.match(page, /loop\.needsTap/);
  assert.match(page, /loop\.resumeFromTap\(\)/);
  assert.match(page, /onClick=\{handleStopHandsFree\}/);
  assert.match(page, /getFailure: micGetFailure/);
});

test("debug numbers are collected only while the voice debug panel (or ?debug) is on, and shown in it", () => {
  assert.match(page, /micDiag\.setEnabled\(voiceDebug\.enabled \|\| debugQuery\)/);
  assert.match(page, /micDiag\.update\(\{ sttStatus: res\.status \}\)/);
  assert.match(panel, /data-testid="mic-diagnostics"/);
  assert.doesNotMatch(readFileSync("src/lib/voice/mic-diagnostics.ts", "utf8"), /fetch\(|sendBeacon|localStorage|sessionStorage/);
});
