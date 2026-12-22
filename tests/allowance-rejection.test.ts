// What the client does once the server says the user's own AI allowance is used up
// (HTTP 429, code daily_limit). Pure logic only; the page wiring is checked in
// tests/allowance-rejection-wiring.test.mjs. This is not a phone test.
//
//   bun test tests/allowance-rejection.test.ts
import { beforeEach, describe, expect, test } from "bun:test";
import {
  COOLDOWN_MS,
  fetchSpeechAudio,
  isAllowanceCoolingDown,
  noteAllowanceRejected,
  resetTtsProviderHealth,
} from "../src/lib/companion/tts-fetch";

const limited = () =>
  new Response(JSON.stringify({ error: "limit", code: "daily_limit" }), {
    status: 429,
    headers: { "content-type": "application/json" },
  });

function fetcher(res: () => Response) {
  const calls: string[] = [];
  const fn = (async (input: RequestInfo | URL) => {
    calls.push(String(input));
    return res();
  }) as typeof fetch;
  return { fn, calls };
}

beforeEach(() => resetTtsProviderHealth());

describe("allowance cool-down", () => {
  test("nothing is cooling before a rejection", () => {
    expect(isAllowanceCoolingDown(0)).toBe(false);
  });

  test("a rejection seen anywhere (STT, AI, TTS) stops every later TTS request for the window", async () => {
    noteAllowanceRejected(1_000);
    expect(isAllowanceCoolingDown(1_001)).toBe(true);
    const f = fetcher(limited);
    const r = await fetchSpeechAudio({
      text: "Hello there",
      mode: "normal",
      preferred: "elevenlabs",
      voices: {},
      fetchImpl: f.fn,
      now: () => 2_000,
      isOnline: () => true,
    });
    expect(f.calls).toEqual([]); // no request would have been sent
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toBe("allowance"); // the device voice is told why
  });

  test("the window ends by itself (no manual renewal) and the route is asked again", async () => {
    noteAllowanceRejected(1_000);
    expect(isAllowanceCoolingDown(1_000 + COOLDOWN_MS.allowance - 1)).toBe(true);
    expect(isAllowanceCoolingDown(1_000 + COOLDOWN_MS.allowance)).toBe(false);
    const f = fetcher(limited);
    const r = await fetchSpeechAudio({
      text: "Hello there",
      mode: "normal",
      preferred: "openai",
      voices: {},
      fetchImpl: f.fn,
      now: () => 1_000 + COOLDOWN_MS.allowance,
      isOnline: () => true,
    });
    expect(f.calls).toEqual(["/api/tts"]);
    expect(r.ok).toBe(false);
  });

  test("a TTS 429 daily_limit starts the same cool-down: one request, then none", async () => {
    const f = fetcher(limited);
    const base = { text: "Hello", mode: "normal", preferred: "openai" as const, voices: {}, fetchImpl: f.fn, isOnline: () => true };
    await fetchSpeechAudio({ ...base, now: () => 5_000 });
    expect(isAllowanceCoolingDown(5_001)).toBe(true);
    await fetchSpeechAudio({ ...base, now: () => 6_000 });
    await fetchSpeechAudio({ ...base, now: () => 7_000 });
    expect(f.calls).toEqual(["/api/tts"]); // not hammered
  });

  test("a rate limit or a provider outage is NOT an allowance rejection", async () => {
    const f = fetcher(
      () => new Response(JSON.stringify({ code: "rate_limited" }), { status: 429, headers: { "content-type": "application/json" } }),
    );
    await fetchSpeechAudio({ text: "Hi", mode: "normal", preferred: "openai", voices: {}, fetchImpl: f.fn, now: () => 9_000, isOnline: () => true });
    expect(isAllowanceCoolingDown(9_001)).toBe(false);
  });

  test("the user's own 'hear it' retry clears the cool-down", () => {
    noteAllowanceRejected(1_000);
    resetTtsProviderHealth();
    expect(isAllowanceCoolingDown(1_001)).toBe(false);
  });
});
