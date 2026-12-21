// Hands-free wiring on the Companion page (source checks; the loop rules themselves
// are unit-tested in tests/hands-free-loop.test.ts).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const page = readFileSync("src/routes/companion.tsx", "utf8");
const prefs = readFileSync("src/lib/companion/voice-action-prefs.ts", "utf8");
const loop = readFileSync("src/lib/companion/hands-free-loop.ts", "utf8");
const mic = readFileSync("src/lib/voice/useMicRecorder.ts", "utf8");

test("hands-free is off by default and remembered per device in guarded localStorage", () => {
  assert.match(prefs, /handsFreeEnabled: false,/);
  assert.match(prefs, /try \{\s*window\.localStorage\.setItem/);
});

test("first start is a tap; restarts are programmatic and never during speech", () => {
  assert.match(page, /loop\.start\(\);\s*setHandsFreeActive\(true\);[\s\S]*?await micStart\(/);
  assert.match(page, /speaking: voiceStatusRef\.current === "speaking" \|\| speechOutstandingRef\.current/);
  assert.match(loop, /if \(s\.speaking \|\| s\.sending \|\| s\.transcribing \|\| s\.micBusy\) return \{ kind: "wait" \}/);
});

test("stop conditions are wired: crisis, hidden, unmount, user tap, errors, muted", () => {
  assert.match(page, /if \(crisisCard\) loopRef\.current\?\.stop\("crisis"\)/);
  assert.match(page, /loop\.stop\("hidden"\)/);
  assert.match(page, /loop\.stop\("unmount"\)/);
  assert.match(page, /loop\.stop\("user"\)/);
  assert.match(page, /status === "failed"[\s\S]*?loop\.stop\("error"\)/);
  assert.match(page, /loop\.stop\("muted"\)/);
  assert.match(page, /hasCrisisCue\(heard\)\) loop\.stop\("crisis"\)/);
});

test("consent gating, quiet hours and voice-reply prefs are still honoured", () => {
  assert.match(page, /getAIConsentState\(\)\.status === "granted"/);
  assert.match(page, /ensureAIConsent\(\{ interactive: true \}\)/);
  assert.match(page, /p\.voiceRepliesEnabled && !inQuietHours\(p\.quietHours\) && !isQuietModeOn\(\)/);
});

test("the recorder reports whether voice was heard and can cancel without sending", () => {
  assert.match(mic, /heardVoice: hasVoiceRef\.current/);
  assert.match(mic, /const cancel = useCallback/);
});

test("the server kill switch is untouched", () => {
  const fn = readFileSync("src/lib/realtime/openai.functions.ts", "utf8");
  assert.match(fn, /process\.env\.REALTIME_VOICE_ENABLED !== "1"/);
});
