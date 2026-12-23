// How the Companion page reacts to an allowance rejection (source checks; the rules
// themselves are unit-tested in tests/hands-free-loop.test.ts and
// tests/allowance-rejection.test.ts). Not a phone test.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const page = readFileSync("src/routes/companion.tsx", "utf8");
const loop = readFileSync("src/lib/companion/hands-free-loop.ts", "utf8");

test("the loop has a dedicated 'allowance' stop reason that says nothing extra", () => {
  assert.match(loop, /\| "allowance"/);
  assert.match(loop, /case "allowance":/);
  assert.match(loop, /replyDone\(spoke: boolean, ok = true, failReason: HandsFreeStopReason = "error"\)/);
});

test("a refused transcription (daily_limit) ends hands-free as 'allowance' and records the rejection", () => {
  assert.match(page, /refusal\.kind === "daily_limit"[\s\S]{0,300}onAllowanceRefused\(refusal\.nextFreeAt\)/);
});

test("a refused reply (/api/ai daily_limit) marks the turn so replyDone stops as 'allowance'", () => {
  assert.match(page, /replyFailReasonRef\.current = "allowance"/);
  assert.match(page, /loop\.replyDone\(speechOutstandingRef\.current, !replyFailedRef\.current, replyFailReasonRef\.current\)/);
});

test("the microphone stream is released, not just muted, when the allowance is used up", () => {
  assert.match(page, /micApiRef\.current = \{\s*start: micStart,\s*cancel: micCancel,\s*getState: micGetState,\s*getFailure: micGetFailure,\s*release: micRelease,\s*\}/);
  assert.match(page, /function onAllowanceRefused\(nextFreeAt\?: string \| null\)[\s\S]*?noteAllowanceRejected\(Date\.now\(\), nextFreeAt\)[\s\S]*?micApiRef\.current\.release\(\)/);
  assert.match(page, /reason === "allowance"[\s\S]{0,120}micApiRef\.current\.release\(\)/);
});

test("the gate refuses to reopen the mic while the allowance is known to be used up", () => {
  // the cool-down still closes the gate; the voice preflight (fresh "not enough left" snapshot) joins it
  assert.match(page, /allowanceExhausted:\s*isAllowanceCoolingDown\(\) \|\| voicePreflight\(peekAllowanceSnapshot\(\)\)\.blocked/);
});

test("tap-to-talk does not open the mic (or call STT/AI) inside the cool-down; it says why once", () => {
  assert.match(
    page,
    /isAllowanceCoolingDown\(\)\) \{[\s\S]{0,400}toastAIRefusal\([\s\S]{0,500}return;\s*\}[\s\S]*?await micStart\(/,
  );
});

test("no spoken fallback is queued for an allowance refusal (no TTS call that would fail again)", () => {
  const block = page.slice(page.indexOf("if (!resp.ok || !resp.body) {"), page.indexOf("setMessages([...baseMessages, { role: \"assistant\", content: \"\" }]);"));
  assert.ok(block.includes("replyFailReasonRef.current"), "refusal block found");
  assert.doesNotMatch(block, /speakIfEnabled|speakQueued|speak\(/);
});
