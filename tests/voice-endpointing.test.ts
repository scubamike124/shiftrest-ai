// Adaptive end-of-speech detection (issue #108), pure Endpointer + trimToSpeech.
// Blocks are 85.3 ms (4096 samples at 48 kHz). The levels are chosen from the code's
// own numbers (old fixed voice level 0.012), not measured on an iPhone.
//   bun test tests/voice-endpointing.test.ts
import { describe, expect, test } from "bun:test";
import {
  ENDPOINT_DEFAULTS,
  Endpointer,
  trimToSpeech,
  type EndReason,
} from "../src/lib/voice/endpointing";

const BLOCK_MS = (4096 / 48000) * 1000;
const COMPANION = {
  ...ENDPOINT_DEFAULTS,
  silenceMs: 2200,
  threshold: 0.012,
  noSpeechMs: 10_000,
  maxMs: 15_000,
};

/** Feeds a list of [rms, ms] segments; returns the first end (if any) and when. */
function run(segments: [number | ((i: number) => number), number][], cfg = COMPANION) {
  const ep = new Endpointer(cfg, 0);
  let t = 0;
  const voicedFlags: boolean[] = [];
  let end: { reason: EndReason; at: number } | null = null;
  for (const [level, ms] of segments) {
    for (let fed = 0, i = 0; fed < ms; fed += BLOCK_MS, i++) {
      t += BLOCK_MS;
      const rms = typeof level === "function" ? level(i) : level;
      const r = ep.push(rms, t);
      voicedFlags.push(r.voiced);
      if (r.end && !end) end = { reason: r.end, at: t };
      if (end) return { ep, end, t, voicedFlags };
    }
  }
  return { ep, end, t, voicedFlags };
}

describe("quiet window", () => {
  test("defaults are 1.5 s (normal) and 1.8 s (very short), ceiling 2.2 s", () => {
    expect(ENDPOINT_DEFAULTS.baseSilenceMs).toBe(1500);
    expect(ENDPOINT_DEFAULTS.shortSilenceMs).toBe(1800);
    const e = new Endpointer(COMPANION, 0);
    e.longestPauseMs = 5000;
    expect(e.windowMs()).toBe(2200);
    expect(new Endpointer({ ...COMPANION, silenceMs: 1400 }, 0).windowMs()).toBeLessThanOrEqual(
      1400,
    );
  });

  test("phrases with 1.0 to 1.4 s pauses are never cut mid-sentence, wherever the pause falls", () => {
    for (const pauseMs of [1000, 1100, 1200, 1300, 1400]) {
      for (const first of [500, 900, 1600, 3000]) {
        // phrase, pause, phrase, pause, phrase, then the real end
        const r = run([
          [0.12, first],
          [0.002, pauseMs],
          [0.12, 1500],
          [0.002, pauseMs],
          [0.12, 1200],
          [0.002, 5000],
        ]);
        const expectedEnd = first + pauseMs + 1500 + pauseMs + 1200;
        expect(r.end!.reason).toBe("silence");
        // the end comes only after the LAST phrase (not inside either pause)
        expect(r.end!.at).toBeGreaterThan(expectedEnd);
      }
    }
  });

  test("a normal utterance ends 1.5 s after the last word", () => {
    const r = run([
      [0.002, 300],
      [0.12, 3000],
      [0.002, 5000],
    ]);
    expect(r.end!.at - 3300).toBeGreaterThan(1450);
    expect(r.end!.at - 3300).toBeLessThan(1700);
  });
});

describe("voice level and noise floor", () => {
  test("quiet room: the old 0.012 level, floor seeded from the first blocks", () => {
    const e = new Endpointer(COMPANION, 0);
    for (let i = 1; i <= 4; i++) e.push(0.002, i * BLOCK_MS);
    expect(e.levelThreshold()).toBe(0.012);
    expect(e.noiseFloor()).toBeCloseTo(0.002, 4);
  });

  test("speech from block 0 never seeds the floor above the cap: the level stays below real speech", () => {
    const r = run([
      [0.1, 2500],
      [0.002, 800],
      [0.1, 2500],
      [0.002, 4000],
    ]);
    expect(r.ep.noiseFloor()!).toBeLessThanOrEqual(0.01);
    expect(r.ep.levelThreshold()).toBeLessThanOrEqual(0.022 + 1e-9);
    expect(r.end!.reason).toBe("silence");
    // all speech blocks were heard as voice
    expect(r.voicedFlags.slice(0, 29).every(Boolean)).toBe(true);
  });

  test("12 s of steady quiet speech (0.025 to 0.03 RMS) from block 0 stays voiced all the way", () => {
    const quiet = (i: number) => (i % 2 ? 0.025 : 0.03);
    const r = run([
      [quiet, 12_000],
      [0.002, 4000],
    ]);
    const speechBlocks = Math.floor(12_000 / BLOCK_MS);
    // the first 3 blocks only seed the floor; from then on every block is voice
    expect(r.voicedFlags.slice(3, speechBlocks - 1).every(Boolean)).toBe(true);
    expect(r.ep.voicedMs).toBeGreaterThan(11_500);
    expect(r.end!.reason).toBe("silence");
    expect(r.end!.at).toBeGreaterThan(12_000);
  });

  test("speech valleys just under the level do not ratchet the level up over a long utterance", () => {
    // 14 s of speech: peaks 0.1, valleys at 0.02 (inside the level while the floor is at its seed)
    const speech = (i: number) => (i % 3 === 0 ? 0.02 : 0.1);
    const r = run([
      [0.002, 400],
      [speech, 14_000],
    ]);
    expect(r.ep.levelThreshold()).toBeLessThan(0.04);
    expect(r.end).toBeNull();
    expect(r.ep.voicedMs).toBeGreaterThan(8000);
  });

  test("quiet speech (0.04) over steady 0.01 noise is voice; the end still comes", () => {
    const r = run([
      [0.01, 600],
      [0.04, 2500],
      [0.01, 6000],
    ]);
    expect(r.ep.hasVoice).toBe(true);
    expect(r.end!.reason).toBe("silence");
    expect(r.end!.at - 3100).toBeLessThan(1800);
  });

  test("steady noise louder than the old level (0.02) is learned as noise, so the recording can end", () => {
    const r = run([
      [0.02, 800],
      [0.12, 2500],
      [0.02, 6000],
    ]);
    expect(r.end!.reason).toBe("silence");
    expect(r.end!.at - 3300).toBeLessThan(2000);
    const alone = run([[0.02, 12_000]]);
    expect(alone.ep.hasVoice).toBe(false);
    expect(alone.end!.reason).toBe("no_speech");
  });

  test("noise that is already above the seed level at the start behaves as before (counts as voice), no worse", () => {
    const r = run([[0.03, 3000]]);
    expect(r.ep.hasVoice).toBe(true);
  });
});

describe("trimToSpeech", () => {
  const block = () => new Float32Array(4096);

  test("keeps half a second either side of the speech", () => {
    const chunks = Array.from({ length: 60 }, block);
    const voiced = chunks.map((_, i) => i >= 25 && i <= 34);
    expect(trimToSpeech(chunks, voiced, 48000).length).toBe(10 + 6 + 6);
    const edge = trimToSpeech(
      chunks,
      chunks.map((_, i) => i < 5),
      48000,
    );
    expect(edge.length).toBe(5 + 6);
  });

  test("no voiced block: the recording is returned untrimmed, as before", () => {
    const chunks = Array.from({ length: 20 }, block);
    expect(
      trimToSpeech(
        chunks,
        chunks.map(() => false),
        48000,
      ),
    ).toBe(chunks);
  });

  test("every voiced block is always kept (random recordings)", () => {
    let seed = 7;
    const rnd = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 2 ** 32;
    for (let n = 0; n < 200; n++) {
      const len = 5 + Math.floor(rnd() * 150);
      const chunks = Array.from({ length: len }, (_, i) => {
        const c = new Float32Array(4096);
        c[0] = i + 1; // tag
        return c;
      });
      const voiced = chunks.map(() => rnd() < 0.15);
      const out = trimToSpeech(chunks, voiced, 48000);
      const tags = new Set(out.map((c) => c[0]));
      voiced.forEach((v, i) => {
        if (v) expect(tags.has(i + 1)).toBe(true);
      });
    }
  });
});
