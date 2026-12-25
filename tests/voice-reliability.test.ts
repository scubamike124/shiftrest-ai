// Voice reliability repairs of 2026-12-25 (pure logic; the same defects are reproduced in a real
// browser by tests/browser-voice/run.mjs):
//   1. a transcription / reply request that never answers is bounded (request-deadline.ts);
//   2. the 15 s recording limit counts from the first word, not from the tap (endpointing.ts);
//   3. the hands-free listen watchdog allows for that (hands-free-loop.ts);
//   4. a double tap on the mic is not sent to speech to text (endpointing.ts isAccidentalStop).
//   bun test tests/voice-reliability.test.ts
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import {
  AI_IDLE_TIMEOUT_MS,
  STT_TIMEOUT_MS,
  startDeadline,
  sttTimeoutFor,
} from "../src/lib/voice/request-deadline";
import {
  ACCIDENTAL_STOP_MS,
  LEAD_KEEP_MS,
  TOO_SHORT_TO_SPEAK_MS,
  ENDPOINT_DEFAULTS,
  Endpointer,
  isAccidentalStop,
  type EndReason,
} from "../src/lib/voice/endpointing";
import { HANDS_FREE_MAX_LISTEN_MS } from "../src/lib/companion/hands-free-loop";

/** A fake clock for startDeadline. */
function clock() {
  let now = 0;
  let seq = 0;
  const timers = new Map<number, { at: number; fn: () => void }>();
  return {
    setTimeout: (fn: () => void, ms: number) => {
      timers.set(++seq, { at: now + ms, fn });
      return seq;
    },
    clearTimeout: (h: unknown) => void timers.delete(h as number),
    advance(ms: number) {
      now += ms;
      for (const [id, t] of [...timers]) {
        if (t.at <= now) {
          timers.delete(id);
          t.fn();
        }
      }
    },
    pending: () => timers.size,
  };
}

describe("request deadline", () => {
  test("a request that never answers is aborted at the limit, and says it timed out", () => {
    const c = clock();
    const d = startDeadline(STT_TIMEOUT_MS, c);
    c.advance(STT_TIMEOUT_MS - 1);
    expect(d.signal.aborted).toBe(false);
    expect(d.timedOut()).toBe(false);
    c.advance(1);
    expect(d.signal.aborted).toBe(true);
    expect(d.timedOut()).toBe(true);
  });

  test("a request that finished in time is never aborted afterwards", () => {
    const c = clock();
    const d = startDeadline(STT_TIMEOUT_MS, c);
    c.advance(900);
    d.clear();
    expect(c.pending()).toBe(0);
    c.advance(STT_TIMEOUT_MS * 3);
    expect(d.signal.aborted).toBe(false);
    expect(d.timedOut()).toBe(false);
  });

  test("every piece of a streamed reply restarts the wait: a slow but live stream is not cut", () => {
    const c = clock();
    const d = startDeadline(AI_IDLE_TIMEOUT_MS, c);
    for (let i = 0; i < 10; i++) {
      c.advance(AI_IDLE_TIMEOUT_MS - 1000);
      d.touch();
    }
    expect(d.signal.aborted).toBe(false);
    c.advance(AI_IDLE_TIMEOUT_MS);
    expect(d.timedOut()).toBe(true);
    // Nothing restarts it after that.
    d.touch();
    expect(c.pending()).toBe(0);
  });

  test("the user's own Stop (the shared controller) is not reported as a timeout", () => {
    const c = clock();
    const ac = new AbortController();
    const d = startDeadline(AI_IDLE_TIMEOUT_MS, { controller: ac, ...c });
    expect(d.signal).toBe(ac.signal);
    ac.abort();
    expect(d.signal.aborted).toBe(true);
    expect(d.timedOut()).toBe(false);
    d.clear();
    c.advance(AI_IDLE_TIMEOUT_MS * 2);
    expect(d.timedOut()).toBe(false);
  });

  test("the limits leave room for a slow phone network and are far below 'forever'", () => {
    expect(STT_TIMEOUT_MS).toBeGreaterThanOrEqual(15_000);
    expect(STT_TIMEOUT_MS).toBeLessThanOrEqual(30_000);
    expect(AI_IDLE_TIMEOUT_MS).toBeGreaterThanOrEqual(20_000);
    expect(AI_IDLE_TIMEOUT_MS).toBeLessThanOrEqual(45_000);
  });

  test("a longer recording gets a longer limit for its upload, within bounds", () => {
    const wav = (s: number) => 44 + s * 32000;
    expect(sttTimeoutFor(0)).toBe(STT_TIMEOUT_MS);
    expect(sttTimeoutFor(wav(3))).toBe(STT_TIMEOUT_MS + 3000);
    expect(sttTimeoutFor(wav(15))).toBe(STT_TIMEOUT_MS + 15_000);
    expect(sttTimeoutFor(wav(600))).toBe(STT_TIMEOUT_MS + 20_000); // never more than 40 s
  });

  test("the Companion page uses both limits", () => {
    const page = readFileSync(new URL("../src/routes/companion.tsx", import.meta.url), "utf8");
    expect(page).toMatch(/startDeadline\(sttTimeoutFor\(\(blob as Blob\)\.size\)\)/);
    expect(page).toMatch(/signal: sttDeadline\.signal/);
    expect(page).toMatch(/startDeadline\(AI_IDLE_TIMEOUT_MS, \{ controller: ac \}\)/);
    expect(page).toMatch(/aiDeadline\?\.touch\(\)/);
  });

  test("the reply limit is armed only when AI permission is already granted, never while its dialog is open", () => {
    // aiFetch() opens the AI-permission dialog first when permission is missing and waits for the
    // answer. A countdown started before that had run out by the time a careful reader tapped
    // "Allow": the request was refused before it was sent and the page said the connection dropped.
    const c = clock();
    const ac = new AbortController();
    const armedTooEarly = startDeadline(AI_IDLE_TIMEOUT_MS, { controller: ac, ...c });
    c.advance(AI_IDLE_TIMEOUT_MS + 3000); // the user reads the dialog
    expect(armedTooEarly.signal.aborted).toBe(true); // a request that starts now is refused at once
    const page = readFileSync(new URL("../src/routes/companion.tsx", import.meta.url), "utf8");
    expect(page).toMatch(
      /if \(getAIConsentState\(\)\.status === "granted"\)\s+aiDeadline = startDeadline\(AI_IDLE_TIMEOUT_MS, \{ controller: ac \}\);/,
    );
  });
});

const BLOCK_MS = (4096 / 48000) * 1000;
const COMPANION = {
  ...ENDPOINT_DEFAULTS,
  silenceMs: 2200,
  threshold: 0.012,
  noSpeechMs: 10_000,
  maxMs: 15_000,
};
function run(segments: [number, number][], cfg = COMPANION) {
  const ep = new Endpointer(cfg, 0);
  let t = 0;
  for (const [rms, ms] of segments) {
    for (let fed = 0; fed < ms; fed += BLOCK_MS) {
      t += BLOCK_MS;
      const r = ep.push(rms, t);
      if (r.end) return { reason: r.end as EndReason, at: t };
    }
  }
  return null;
}

describe("recording length limit", () => {
  test("6 s of thinking, then 11 s of speech: the whole sentence is recorded (it used to be cut at 15 s)", () => {
    const end = run([
      [0.002, 6000],
      [0.12, 11_000],
      [0.002, 4000],
    ])!;
    expect(end.reason).toBe("silence");
    expect(end.at).toBeGreaterThan(17_000 + 1400);
    expect(end.at).toBeLessThan(17_000 + 2300);
  });

  test("the utterance is still limited to 15 s: the kept lead-in plus the speech, counted from the first word", () => {
    const end = run([
      [0.002, 6000],
      [0.12, 30_000],
    ])!;
    expect(end.reason).toBe("max_length");
    // 0.5 s of quiet is kept in front of the first word, so 14.5 s of speech make a 15 s upload.
    expect(end.at).toBeGreaterThan(6000 + 15_000 - LEAD_KEEP_MS - 2 * BLOCK_MS);
    expect(end.at).toBeLessThan(6000 + 15_000 - LEAD_KEEP_MS + 3 * BLOCK_MS);
  });

  test("the uploaded audio is never longer than the limit, wherever the first word falls", () => {
    for (const quietMs of [0, 200, 500, 1200, 6000, 9900]) {
      const end = run([
        [0.002, quietMs],
        [0.12, 60_000],
      ])!;
      expect(end.reason).toBe("max_length");
      const firstVoiceAt = Math.ceil(quietMs / BLOCK_MS) * BLOCK_MS;
      const uploadedMs = end.at - firstVoiceAt + Math.min(LEAD_KEEP_MS, firstVoiceAt);
      expect(uploadedMs).toBeLessThanOrEqual(15_000 + 2 * BLOCK_MS);
      expect(uploadedMs).toBeGreaterThan(15_000 - 2 * BLOCK_MS);
    }
  });

  test("speaking from the first moment still ends at 15 s, exactly as before", () => {
    const end = run([[0.12, 30_000]])!;
    expect(end.reason).toBe("max_length");
    expect(end.at).toBeLessThan(15_000 + 3 * BLOCK_MS);
  });

  test("no word at all still ends at the 10 s no-speech limit", () => {
    const end = run([[0.002, 30_000]])!;
    expect(end.reason).toBe("no_speech");
    expect(end.at).toBeLessThan(10_000 + 2 * BLOCK_MS);
  });

  test("a capture is never open longer than the no-speech wait plus the speech limit", () => {
    // First word at the last possible moment, then speech that never pauses.
    const end = run([
      [0.002, 9900],
      [0.12, 60_000],
    ])!;
    expect(end.reason).toBe("max_length");
    expect(end.at).toBeLessThanOrEqual(COMPANION.noSpeechMs + COMPANION.maxMs + 2 * BLOCK_MS);
  });

  test("a recorder whose no-speech wait is longer than its limit still ends at the limit without a word", () => {
    const end = run([[0.002, 30_000]], { ...COMPANION, noSpeechMs: 20_000, maxMs: 12_000 })!;
    expect(end.reason).toBe("max_length");
    expect(end.at).toBeLessThan(12_000 + 2 * BLOCK_MS);
  });

  test("the hands-free listen watchdog outlasts the longest legitimate capture", () => {
    expect(HANDS_FREE_MAX_LISTEN_MS).toBeGreaterThanOrEqual(COMPANION.noSpeechMs + COMPANION.maxMs + 5000);
    // The Companion page really uses these recorder limits.
    const page = readFileSync(new URL("../src/routes/companion.tsx", import.meta.url), "utf8");
    expect(page).toMatch(/useMicRecorder\(\{ silenceMs: 2200, maxMs: 15_000, noSpeechMs: 10_000, timing: true \}\)/);
  });
});

describe("double tap on the mic", () => {
  const wav = (ms: number) => 44 + Math.round((ms / 1000) * 32000);

  test("stopped by hand at once with no voice: not an utterance, nothing is uploaded", () => {
    // One audio block (85 ms) used to be enough for an upload.
    expect(isAccidentalStop("manual", false, wav(85))).toBe(true);
    expect(isAccidentalStop("manual", false, wav(300))).toBe(true);
    expect(isAccidentalStop("manual", false, wav(ACCIDENTAL_STOP_MS - 10))).toBe(true);
  });

  test("a start-up click that counted as voice does not make a 90 ms tap an utterance", () => {
    expect(isAccidentalStop("manual", true, wav(90))).toBe(true);
    expect(isAccidentalStop("manual", true, wav(TOO_SHORT_TO_SPEAK_MS - 10))).toBe(true);
  });

  test("everything else is still left to the transcript", () => {
    // Voice was heard and there was time for a word ("yes").
    expect(isAccidentalStop("manual", true, wav(TOO_SHORT_TO_SPEAK_MS + 10))).toBe(false);
    expect(isAccidentalStop("manual", true, wav(700))).toBe(false);
    // A longer hand-stopped recording of a quiet speaker.
    expect(isAccidentalStop("manual", false, wav(ACCIDENTAL_STOP_MS + 10))).toBe(false);
    expect(isAccidentalStop("manual", false, wav(4000))).toBe(false);
    // Recordings that ended by themselves.
    expect(isAccidentalStop("silence", false, wav(300))).toBe(false);
    expect(isAccidentalStop("no_speech", false, wav(10_000))).toBe(false);
    expect(isAccidentalStop("max_length", true, wav(15_000))).toBe(false);
    expect(isAccidentalStop(undefined, false, wav(100))).toBe(false);
  });

  test("the Companion page checks it for tap turns before transcribing", () => {
    const page = readFileSync(new URL("../src/routes/companion.tsx", import.meta.url), "utf8");
    const at = page.indexOf("isAccidentalStop(meta.reason, meta.heardVoice, blob.size)");
    expect(at).toBeGreaterThan(0);
    expect(page.indexOf("void transcribeAndSend(blob, false, gen);", at)).toBeGreaterThan(at);
  });
});

describe("streamed voice is opt-in", () => {
  test("without the build variable the page asks for the whole clip", () => {
    const source = readFileSync(new URL("../src/lib/companion/speak.ts", import.meta.url), "utf8");
    expect(source).toContain('?.VITE_COMPANION_TTS_STREAM === "on"');
    expect(source).not.toContain("VITE_COMPANION_TTS_STREAM ??");
  });
});
