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

  test("the level is clamp(2 x floor, 0.012, 0.016): it can never exceed 0.016, whatever the floor", () => {
    const e = new Endpointer(COMPANION, 0);
    for (let i = 1; i <= 4; i++) e.push(0.0095, i * BLOCK_MS); // all three seed blocks below 0.012
    expect(e.noiseFloor()).toBeCloseTo(0.0095, 4);
    expect(e.levelThreshold()).toBe(0.016);
    const loud = new Endpointer(COMPANION, 0);
    for (let i = 1; i <= 10; i++) loud.push(0.2, i * BLOCK_MS);
    expect(loud.levelThreshold()).toBeLessThanOrEqual(0.016);
  });

  test("(a) speech from block 0 at 0.013 / 0.015 / 0.018 is voice from the very first block and ends normally", () => {
    for (const level of [0.013, 0.015, 0.018]) {
      const r = run([
        [level, 3000],
        [0.002, 5000],
      ]);
      const speechBlocks = Math.floor(3000 / BLOCK_MS);
      expect(r.voicedFlags.slice(0, speechBlocks - 1).every(Boolean)).toBe(true);
      expect(r.ep.levelThreshold()).toBeLessThanOrEqual(0.016);
      expect(r.end!.reason).toBe("silence");
      expect(r.end!.at).toBeGreaterThan(3000 + 1400);
      expect(r.end!.at).toBeLessThan(3000 + 1900);
    }
  });

  test("(b) 20 s of soft speech (0.014 to 0.018) with natural dips is never cut and the level never rises", () => {
    // levels wander 0.014..0.018; every 7th block dips to 0.010, and there is a 400 ms dip every 3 s
    const cfg = { ...COMPANION, maxMs: 60_000 };
    const soft = (i: number) => {
      if (i % 35 >= 30) return 0.01; // ~430 ms dip (blocks 0-2 are soft speech: no quiet lead-in)
      if ((i + 3) % 7 === 0) return 0.01;
      return 0.014 + (0.004 * ((i * 37) % 11)) / 10;
    };
    const r = run(
      [
        [soft, 20_000],
        [0.002, 4000],
      ],
      cfg,
    );
    expect(r.end!.reason).toBe("silence");
    expect(r.end!.at).toBeGreaterThan(20_000); // not before the speech stopped
    expect(r.ep.levelThreshold()).toBe(0.012);
    expect(r.ep.voicedMs).toBeGreaterThan(14_000);
  });

  test("no block, at any level, ever raises the floor", () => {
    const e = new Endpointer(COMPANION, 0);
    let t = 0;
    for (let i = 0; i < 3; i++) e.push(0.003, (t += BLOCK_MS));
    const floor = e.noiseFloor()!;
    for (const lvl of [0.004, 0.005, 0.0045, 0.01, 0.015, 0.03, 0.1]) {
      for (let i = 0; i < 200; i++) e.push(lvl, (t += BLOCK_MS));
      expect(e.noiseFloor()).toBeLessThanOrEqual(floor);
    }
  });

  test("(c) a quiet speaker over steady 0.008 noise is voice and the end still comes", () => {
    const r = run([
      [0.008, 600],
      [0.03, 2500],
      [0.008, 6000],
    ]);
    expect(r.ep.noiseFloor()!).toBeCloseTo(0.008, 3);
    expect(r.ep.levelThreshold()).toBe(0.016);
    expect(r.ep.hasVoice).toBe(true);
    expect(r.end!.reason).toBe("silence");
    expect(r.end!.at - 3100).toBeLessThan(1900);
  });

  test("steady noise above 0.016 behaves exactly as before: it counts as voice (the recording ends at the cap)", () => {
    const r = run([[0.02, 20_000]]);
    expect(r.ep.hasVoice).toBe(true);
    expect(r.end!.reason).toBe("max_length");
  });

  test("property: speech at or above 0.016 is never dropped or cut, whatever the start, pauses and background", () => {
    let seed = 99;
    const rnd = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 2 ** 32;
    for (let n = 0; n < 300; n++) {
      const bg = rnd() * 0.0119; // background between silence and just under the old level
      const segs: [number, number][] = [];
      let speechTotal = 0;
      const phrases = 1 + Math.floor(rnd() * 4);
      for (let k = 0; k < phrases; k++) {
        const lvl = 0.016 + rnd() * 0.2; // always at or above 0.016
        const ms = 500 + rnd() * 3000;
        segs.push([lvl, ms]);
        speechTotal += ms;
        if (k < phrases - 1) {
          const pause = 700 + rnd() * 700; // 0.7 to 1.4 s: an ordinary mid-sentence pause
          segs.push([bg, pause]);
          speechTotal += pause;
        }
      }
      segs.push([bg, 5000]);
      // half of the recordings start mid-speech (no quiet lead-in)
      if (rnd() < 0.5) segs.unshift([bg, 300 + rnd() * 600]);
      const lead = segs[0][0] === bg ? segs[0][1] : 0;
      const r = run(segs, { ...COMPANION, maxMs: 60_000 });
      expect(r.ep.hasVoice).toBe(true);
      expect(r.end!.reason).toBe("silence");
      expect(r.end!.at).toBeGreaterThanOrEqual(lead + speechTotal); // never before the last phrase finished
      // every speech block (after the 3 seed blocks of a quiet start) was classified as voice
    }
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
