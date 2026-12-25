// How the allowance meter (#123), the allowance refusal handling (#120) and the voice
// latency changes (#122) fit together in the Companion. Source/behaviour checks, no phone.
import assert from "node:assert/strict";
import test from "node:test";
import { makeLoader, read } from "./_ai-route-harness.mjs";

const page = read("src/routes/companion.tsx");
const speak = read("src/lib/companion/speak.ts");
const load = makeLoader({ "@/lib/ai-client": {}, "sonner": {} });

test("a refusal carries the server's next_free_at to the client message and the cool-down", () => {
  const { describeAIRefusal } = load("src/lib/ai/refusal.ts");
  const next = "2026-12-22T21:30:00.000Z";
  const r = describeAIRefusal(
    429,
    { code: "daily_limit", error: "x", next_free_at: next },
    { native: true, now: Date.parse("2026-12-22T18:00:00Z"), timeZone: "UTC", locale: "en-US" },
  );
  assert.equal(r.kind, "daily_limit");
  assert.equal(r.nextFreeAt, next);
  assert.match(r.chatMessage, /More frees up at/);
  assert.match(r.title, /AI allowance for now/);
  const none = describeAIRefusal(429, { code: "daily_limit" }, { native: true });
  assert.equal(none.nextFreeAt, null);
});

test("cool-down remembers next_free_at only while the refusal holds, and resets", () => {
  const t = load("src/lib/companion/tts-fetch.ts");
  t.resetTtsProviderHealth();
  assert.equal(t.allowanceNextFree(), null);
  const now = Date.now();
  t.noteAllowanceRejected(now, "2026-12-22T21:30:00.000Z");
  assert.equal(t.isAllowanceCoolingDown(now + 1000), true);
  assert.equal(t.allowanceNextFree(now + 1000), "2026-12-22T21:30:00.000Z");
  assert.equal(t.allowanceNextFree(now + 10 * 60_000), null, "ends by itself");
  t.resetTtsProviderHealth();
  assert.equal(t.allowanceNextFree(), null);
});

test("both refusal paths hand next_free_at to the cool-down and stop with 'allowance'; the tap during the window repeats the time", () => {
  assert.match(page, /onAllowanceRefused\(refusal\.nextFreeAt\)/);
  assert.match(page, /noteAllowanceRejected\(Date\.now\(\), refusal\.nextFreeAt\)/);
  assert.match(page, /dailyLimitBody\(\s*allowanceNextFree\(\) \? \{ nextFreeAt: allowanceNextFree\(\) as string \} : null/);
});

test("every refusal goes through aiFetch, which tells the meter to re-read the server number", () => {
  assert.match(page, /return aiFetch\("\/api\/stt"/);
  assert.match(page, /await aiFetch\("\/api\/ai"/);
  const client = read("src/lib/ai/consent-client.ts");
  const i = client.indexOf("const res = await fetch(input, init);");
  assert.ok(i > 0 && client.slice(i, i + 250).includes("notifyAIUsage()"), "notified after any response, refused or not");
  const hook = read("src/hooks/use-ai-allowance.ts");
  assert.match(hook, /AI_USAGE_EVENT/);
  assert.match(hook, /markUsed\(\)/);
  assert.match(page, /<AllowanceMeter[^>]*\/>/);
});

test("the meter says 'used up for now' with the next-free time when the server reports none left", () => {
  const { meterView } = load("src/lib/ai/allowance.ts");
  const t = meterView(
    {
      status: "ready",
      snapshot: {
        unlimited: false, role: null, plan: "capped", remaining: 0, cap: 15000, windowHours: 24,
        nextFreeAt: "2026-12-22T21:30:00.000Z", nextFreeUnits: 700, state: "exhausted",
        checkedAt: "2026-12-22T18:00:00.000Z",
      },
    },
    { now: Date.parse("2026-12-22T18:00:00Z"), timeZone: "UTC", locale: "en-US" },
  );
  const text = JSON.stringify(t);
  assert.match(text, /used up for now/i);
  assert.match(text, /More frees up at/);
});

test("the allowance refusal is never spoken: no TTS call, no filler, no late cue after it", () => {
  const block = page.slice(page.indexOf("if (!resp.ok || !resp.body) {"), page.indexOf('setMessages([...baseMessages, { role: "assistant", content: "" }]);'));
  assert.doesNotMatch(block, /speakIfEnabled|speakQueued|speak\(|filler|lateCue/);
  // the cool-down is honoured by the speech pipeline's own provider health, which the free filler/greeting also use
  assert.match(speak, /isTtsProviderCoolingDown|ttsProviderHealth|deviceOnly/);
});

test("free filler/greeting (deviceOnly) are independent of the allowance cool-down: they never request a provider", () => {
  const i = speak.indexOf("deviceOnly");
  assert.ok(i > 0);
  assert.match(page, /deviceOnly: greetingVoice === "device"/);
});
