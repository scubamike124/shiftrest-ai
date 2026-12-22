// Independent verification lane (22 Dec 2026): the spoken-command router must not turn bedtime,
// hydration or sleep-math talk into an alarm (issue #4), probed beyond the existing list.
//   bun test tests/rp-verify-intents.test.ts
import { describe, expect, test } from "bun:test";

process.env.VITE_SUPABASE_URL = "https://stub.invalid";
process.env.VITE_SUPABASE_PUBLISHABLE_KEY = "stub-key";
process.env.SUPABASE_URL = "https://stub.invalid";
process.env.SUPABASE_PUBLISHABLE_KEY = "stub-key";

const { parseIntent } = await import("../src/lib/voice/intent-router");
const { intentToAction } = await import("../src/lib/companion/actions");

/** What the Companion page does with an utterance: a confident parse becomes a proposed action. */
const proposed = (t: string) => {
  const p = parseIntent(t);
  return p.confidence >= 0.6 ? intentToAction(p.intent) : null;
};

describe("bedtime / hydration utterances reach the AI, never a local action", () => {
  for (const t of [
    "What time should I go to bed if I wake up at 6 AM and want to be hydrated?",
    "I wake up at 6 AM, when should I go to bed?",
    "What time should I drink water before bed if I wake at 6?",
    "How much water should I drink before bed if I set an alarm for 6?",
    "Should I set an alarm for 6 AM or 6:30?",
    "I need to wake up at 6 am tomorrow, how much sleep will I get if I go to bed at 10?",
    "Is it ok to wake up at 6 and drink water first thing",
    "Tell me about hydration and sleep, I wake at 6 AM",
    "I want to be hydrated when I wake up at 6 AM, what time should I go to bed",
    "Hydration reminder at 9 pm",
    "bedtime at 10 pm",
    "go to bed at 10pm and wake up at 6am",
    "Remind me to hydrate before bed",
  ]) {
    test(t, () => expect(proposed(t)).toBeNull());
  }
});

describe("explicit alarm commands still propose a card (the user confirms it)", () => {
  for (const t of ["Set an alarm for 6 AM", "wake me up at 6 am", "set alarm 6 am please"]) {
    test(t, () => expect(proposed(t)?.kind).toBe("create_alarm"));
  }
});
