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
  assert.match(page, /stopAndDiscard\(loop, micApiRef\.current, "hidden"\)/);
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

test("hot-mic guards are wired into the page", () => {
  assert.match(page, /listen: \(\) => \{\s*captureGenRef\.current = pttGenRef\.current;\s*return openCapture\(/);
  assert.match(page, /d\?\.status === "started"[\s\S]*?onSpeechStartedWhileOpen\(loop, micApiRef\.current\)/);
  assert.equal((page.match(/stopAndDiscard\(loopRef\.current, micApiRef\.current\)/g) ?? []).length, 3);
  assert.match(page, /loop\?\.captureClosed\(\);/);
  // the conversation generation is taken when the capture STARTS, and a reset in between drops it
  assert.match(page, /captureGenRef\.current = pttGenRef\.current;\s*await micStart/);
  assert.match(page, /if \(gen !== pttGenRef\.current\) return; \/\/ the conversation was reset while recording/);
  assert.match(page, /Paused while I was speaking\. Tap to talk again\./);
  assert.match(page, /toast\.error\(micError \?\? MIC_START_FAILED_MESSAGE, MIC_TOAST\)/);
  assert.match(page, /micApiRef\.current\.cancel\(\); \/\/ also aborts a mic that is still opening/);
  assert.match(page, /loop\.markListening\(\)/);
  // a reply that never reached the AI (no session) is not a good reply
  assert.match(page, /replyFailedRef\.current = true;\s*track\(\{ event: "voice_turn_failed", stage: "auth" \}\)/);
  // only chunks that were really queued can hold the loop waiting for "turn ended"
  assert.match(page, /if \(\s*speakQueued\([\s\S]*?\)\s*\) \{\s*speechOutstandingRef\.current = true;/);
});

test("the recorder resumes any non-running context and aborts cancelled starts", () => {
  // resume once inside the tap, and once more after the permission prompt (bounded), see mic-activation.test.ts
  assert.match(mic, /\(c\.state as string\) !== "running"\) \{[\s\S]*?await Promise\.race\(\[\s*resumeQuietly\(c\)/);
  assert.match(mic, /audio_context_not_running/);
  assert.match(mic, /stateRef\.current !== "listening" && stateRef\.current !== "requesting"/);
  assert.match(mic, /gen !== genRef\.current/);
});

test("hidden app, Stop and stale transcripts (review round 3)", () => {
  // nothing is recorded or uploaded in the background, hands-free or not
  assert.match(page, /stopAndDiscard\(loop, micApiRef\.current, "hidden"\)/);
  assert.equal((page.match(/stopAndDiscard\(loop, micApiRef\.current, "hidden"\)/g) ?? []).length, 2);
  // Stop drops a transcript still in flight
  assert.match(page, /function handleStop\(\) \{[\s\S]*?pttGenRef\.current \+= 1;[\s\S]*?setTranscribing\(false\)/);
  // every await in transcribeAndSend re-checks the generation before touching the loop or toasts
  const body = page.slice(page.indexOf("async function transcribeAndSend"), page.indexOf("async function handlePushToTalk"));
  assert.ok((body.match(/if \(stale\(\)\) return/g) ?? []).length >= 5);
  assert.match(body, /\} catch \{\s*if \(stale\(\)\) return;/);
  assert.match(body, /if \(!stale\(\)\) setTranscribing\(false\)/);
  assert.match(mic, /: MIC_START_FAILED_MESSAGE,\s*\);/);
});

test("first tap on the mic starts recording and every mic-path toast goes to the top (real-browser review)", () => {
  // The permission answer is loaded on mount (retried once, and on every tap), so the first tap is not spent loading it.
  assert.match(page, /void preloadConsent\(\s*\(\) => loadAIConsent\(\),/);
  // After a tap spent loading it, the outcome is decided on the status it left, never on ensureAIConsent's result alone.
  assert.match(page, /consentTapOutcome\(ok, getAIConsentState\(\)\.status\)/);
  assert.match(page, /if \(outcome\.kind === "tap_again"\) toast\(outcome\.message, MIC_TOAST\);\s*else toast\.error\(outcome\.message, MIC_TOAST\);/);
  // The bottom toast slot is the composer row, so each toast on the mic path asks for the top.
  assert.match(page, /const MIC_TOAST = \{ position: "top-center" \} as const;/);
  const markers = [
    "toast(rt.error", "toast.error(rt.error", "toast(msg", 'toast("Paused while I was speaking', 'toast("I didn\'t hear anything',
    'toast("A reply is still in progress', "toast.error(micError", 'toast(stopMessage("muted")', "toast(outcome.message", "toast.error(outcome.message",
    'toast.error("I couldn\'t understand that',
  ];
  for (const m of markers) {
    const at = page.indexOf(m);
    assert.ok(at >= 0, `toast on the mic path not found: ${m}`);
    let n = 0;
    for (let from = at; from >= 0; from = page.indexOf(m, from + 1)) {
      const start = page.lastIndexOf("toast", from);
      const end = page.indexOf(";", from);
      assert.ok(page.slice(start, end).includes("MIC_TOAST"), `toast without the top position: ${m}`);
      n++;
    }
    assert.ok(n >= 1);
  }
  const toaster = readFileSync("src/components/ui/sonner.tsx", "utf8");
  assert.equal((toaster.match(/top: "calc\(12px \+ env\(safe-area-inset-top, 0px\)\)"/g) ?? []).length, 2);
});
