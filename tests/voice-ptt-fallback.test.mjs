// Live voice is off by default on the server (spend kill switch). When it is,
// the mic button must still work as tap-to-talk: record, transcribe with the
// existing /api/stt, send through the normal text path (spoken reply).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const hook = readFileSync("src/lib/realtime/useOpenAIRealtime.ts", "utf8");
const page = readFileSync("src/routes/companion.tsx", "utf8");

test("hook reports voice_disabled as voiceUnavailable with an honest message", () => {
  assert.match(hook, /setVoiceUnavailable\(true\)/);
  assert.match(hook, /voiceUnavailable,\n/);
  assert.match(hook, /LIVE_VOICE_OFF_MESSAGE/);
  assert.doesNotMatch(hook, /You can keep using the text coach/);
});

test("the first tap uses the recorder directly by default", () => {
  assert.match(page, /if \(import.meta.env.VITE_REALTIME_VOICE_ENABLED !== "1" \|\| rt\.voiceUnavailable[\s\S]*?await handlePushToTalk\(\);\s*return;/);
  assert.doesNotMatch(page, /greetSpokenRef|onFirstGesture, \{ once|CompanionIntroSheet|Turn on Companion Mode/);
  assert.match(page, /data-companion-composer onSubmit/);
  assert.match(page, /aiFetch\("\/api\/stt"/);
  assert.match(page, /handleSendRef\.current\(undefined, heard, true\)/);
  assert.match(page, /micStop\(\)/);
});

test("tap-to-talk never drops speech, asks consent first, and ignores stale transcripts", () => {
  assert.match(page, /getAIConsentState\(\)\.status !== "granted"[\s\S]*?ensureAIConsent\(\{ interactive: true \}\)/);
  assert.match(page, /if \(sendingRef\.current\) \{[\s\S]*?setInput\(heard\)/);
  assert.match(page, /gen !== pttGenRef\.current/);
  assert.doesNotMatch(page, /[^.]fetch\("\/api\/stt"/);
});

test("the server kill switch itself is unchanged (owner spend control)", () => {
  const fn = readFileSync("src/lib/realtime/openai.functions.ts", "utf8");
  assert.match(fn, /process\.env\.REALTIME_VOICE_ENABLED !== "1"/);
});
