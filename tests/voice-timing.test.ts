// Voice timing store (issue #108): stage maths, ring buffer, p50/p95, privacy.
//   bun test tests/voice-timing.test.ts
import { describe, expect, test } from "bun:test";
import {
  createTimingStore,
  durationsOf,
  percentile,
  readoutRows,
  slowestStage,
  statsOf,
  summaryLine,
  type TimingStore,
} from "../src/lib/companion/voice-timing";
import { trimToSpeech, Endpointer, ENDPOINT_DEFAULTS } from "../src/lib/voice/endpointing";
import { isVoiceDebugQuery } from "../src/components/companion/useVoiceDebug";

function clock() {
  let t = 0;
  return { now: () => t, set: (v: number) => (t = v), adv: (d: number) => (t += d) };
}

/** A full spoken turn with the given stage lengths (ms). */
function turn(
  store: TimingStore,
  c: ReturnType<typeof clock>,
  s: Partial<Record<string, number>> = {},
) {
  const d = {
    end: 1200,
    stt: 1500,
    hand: 20,
    tok: 1800,
    tts1: 400,
    clip: 1100,
    snd: 60,
    rest: 900,
    ...s,
  };
  store.beginTurn("tap", c.now());
  c.adv(d.end);
  store.mark("recorder_stopped");
  store.mark("stt_request_start");
  c.adv(d.stt);
  store.mark("stt_response");
  c.adv(d.hand);
  store.markAiRequest();
  c.adv(d.tok);
  store.mark("ai_first_token");
  c.adv(d.tts1);
  store.mark("tts_first_request");
  c.adv(d.clip);
  store.mark("tts_first_audio_byte");
  c.adv(d.snd);
  store.mark("playback_start");
  c.adv(d.rest);
  store.mark("ai_done");
}

describe("stage durations", () => {
  test("each stage is the time between its two marks; the total runs from speech end to first sound", () => {
    const c = clock();
    const store = createTimingStore({ now: c.now });
    turn(store, c);
    const d = durationsOf(store.turns()[0]);
    expect(d.endpointing).toBe(1200);
    expect(d.stt_wait).toBe(1500);
    expect(d.to_ai).toBe(20);
    expect(d.ai_first_token).toBe(1800);
    expect(d.to_tts).toBe(400);
    expect(d.tts_clip).toBe(1100);
    expect(d.to_sound).toBe(60);
    expect(d.time_to_first_sound).toBe(1200 + 1500 + 20 + 1800 + 400 + 1100 + 60);
    // ai_done arrives AFTER the first sound (the reply keeps streaming): still recorded
    expect(d.ai_total).toBe(1800 + 400 + 1100 + 60 + 900);
  });

  test("a missing mark leaves that stage out instead of inventing a number", () => {
    const c = clock();
    const store = createTimingStore({ now: c.now });
    store.beginTurn("hands_free", c.now());
    c.adv(1000);
    store.mark("recorder_stopped");
    const d = durationsOf(store.turns()[0]);
    expect(d.endpointing).toBe(1000);
    expect(d.stt_wait).toBeUndefined();
    expect(d.time_to_first_sound).toBeUndefined();
  });

  test("the first occurrence of a mark wins (a second sentence does not move it)", () => {
    const c = clock();
    const store = createTimingStore({ now: c.now });
    turn(store, c);
    const before = { ...store.turns()[0].marks };
    c.adv(500);
    store.mark("tts_first_request");
    store.mark("playback_start");
    expect(store.turns()[0].marks).toEqual(before);
  });

  test("sound marks need the reply's first word: a greeting or replay is never timed as the answer", () => {
    const c = clock();
    const store = createTimingStore({ now: c.now });
    store.beginTurn("tap", c.now());
    c.adv(500);
    store.mark("tts_first_request"); // some other speech, no reply yet
    store.mark("playback_start");
    expect(store.turns()[0].marks.tts_first_request).toBeUndefined();
    expect(store.turns()[0].marks.playback_start).toBeUndefined();
  });

  test("marks with no open turn are ignored", () => {
    const c = clock();
    const store = createTimingStore({ now: c.now });
    store.mark("stt_response");
    expect(store.turns().length).toBe(0);
  });

  test("a typed message starts its own turn at the AI request; a spoken one joins the open turn", () => {
    const c = clock();
    const store = createTimingStore({ now: c.now });
    store.markAiRequest();
    expect(store.turns()[0].kind).toBe("typed");
    store.beginTurn("tap", c.now());
    store.markAiRequest(); // joins
    expect(store.turns().length).toBe(2);
    store.markAiRequest(undefined, true); // typed by hand while a voice turn is open: new turn
    expect(store.turns().length).toBe(3);
    expect(store.turns()[2].kind).toBe("typed");
  });

  test("a turn that never got a sound is abandoned after the stale limit", () => {
    const c = clock();
    const store = createTimingStore({ now: c.now, staleMs: 10_000 });
    store.beginTurn("tap", c.now());
    c.adv(20_000);
    store.mark("stt_response");
    expect(store.turns()[0].marks.stt_response).toBeUndefined();
  });
});

describe("history and statistics", () => {
  test("keeps only the last 20 turns", () => {
    const c = clock();
    const store = createTimingStore({ now: c.now });
    for (let i = 0; i < 27; i++) turn(store, c);
    expect(store.turns().length).toBe(20);
    expect(store.turns()[0].n).toBe(8);
    expect(store.turns()[19].n).toBe(27);
  });

  test("percentiles: p50 and p95 with interpolation", () => {
    expect(percentile([], 50)).toBeNull();
    expect(percentile([5000], 95)).toBe(5000);
    const xs = Array.from({ length: 20 }, (_, i) => (i + 1) * 100); // 100..2000
    expect(percentile(xs, 50)).toBe(1050);
    expect(percentile(xs, 95)).toBe(1905);
    expect(percentile([300, 100, 200], 50)).toBe(200); // unsorted input
  });

  test("session stats per stage over the stored turns", () => {
    const c = clock();
    const store = createTimingStore({ now: c.now });
    for (const clip of [800, 1000, 1200, 3000]) turn(store, c, { clip });
    const st = statsOf(store.turns());
    expect(st.tts_clip!.n).toBe(4);
    expect(st.tts_clip!.p50).toBe(1100);
    expect(st.tts_clip!.p95).toBe(2730);
  });

  test("the one-line summary names the time to first sound and the slowest stage", () => {
    const c = clock();
    const store = createTimingStore({ now: c.now });
    expect(summaryLine(store.turns())).toBe("No completed voice turn yet.");
    turn(store, c, { tok: 5200 });
    const line = summaryLine(store.turns());
    expect(line).toContain("Time to first sound: 9.5 s");
    expect(line).toContain("slowest: AI first word 5.2 s");
    expect(slowestStage(store.turns()[0])!.id).toBe("ai_first_token");
    turn(store, c);
    expect(summaryLine(store.turns())).toMatch(/p50 .* p95 .* over 2 turns/);
  });

  test("readout rows give last / p50 / p95 and a total row", () => {
    const c = clock();
    const store = createTimingStore({ now: c.now });
    turn(store, c);
    turn(store, c, { stt: 2500 });
    const rows = readoutRows(store.turns());
    const stt = rows.find((r) => r.id === "stt_wait")!;
    expect(stt.last).toBe(2500);
    expect(stt.p50).toBe(2000);
    const total = rows.find((r) => r.id === "time_to_first_sound")!;
    expect(total.n).toBe(2);
  });

  test("first turn of the session is flagged; clear() resets everything", () => {
    const c = clock();
    const store = createTimingStore({ now: c.now });
    turn(store, c);
    turn(store, c);
    expect(store.turns()[0].firstOfSession).toBe(true);
    expect(store.turns()[1].firstOfSession).toBe(false);
    store.clear();
    expect(store.turns().length).toBe(0);
    turn(store, c);
    expect(store.turns()[0].n).toBe(1);
  });

  test("subscribers are told about every change; a throwing subscriber does not break marking", () => {
    const c = clock();
    const store = createTimingStore({ now: c.now });
    let calls = 0;
    store.subscribe(() => {
      calls++;
      throw new Error("bad listener");
    });
    const v0 = store.version();
    turn(store, c);
    expect(calls).toBeGreaterThan(5);
    expect(store.version()).toBeGreaterThan(v0);
    expect(store.turns().length).toBe(1);
  });
});

describe("privacy", () => {
  test("a stored turn holds numbers and two short labels only: no text, audio, ids or addresses", () => {
    const c = clock();
    const store = createTimingStore({ now: c.now });
    store.beginTurn("hands_free", c.now());
    store.annotate({ endReason: "silence" });
    turn(store, c);
    const t = store.turns()[0];
    expect(Object.keys(t).sort()).toEqual(["endReason", "firstOfSession", "kind", "marks", "n"]);
    expect(t.kind).toBe("hands_free");
    expect(t.endReason).toBe("silence");
    for (const v of Object.values(t.marks)) expect(typeof v).toBe("number");
    // Every value is a number, a boolean or one of the fixed labels.
    const strings = [t.kind, t.endReason, ...Object.keys(t.marks)];
    const allowed = /^(tap|hands_free|typed|silence|no_speech|max_length|manual|[a-z_]+)$/;
    for (const sv of strings) expect(String(sv)).toMatch(allowed);
  });

  test("the timing module and readout never send anything (no fetch, beacon, analytics or storage of timings)", async () => {
    const { readFileSync } = await import("node:fs");
    for (const f of [
      "src/lib/companion/voice-timing.ts",
      "src/components/companion/VoiceTimingReadout.tsx",
      "src/components/companion/useVoiceDebug.ts",
    ]) {
      const src = readFileSync(new URL(`../${f}`, import.meta.url), "utf8")
        .replace(/\/\/[^\n]*/g, "")
        .replace(/\/\*[\s\S]*?\*\//g, "");
      expect(src).not.toMatch(
        /\bfetch\(|sendBeacon|XMLHttpRequest|WebSocket|track\(|analytics|localStorage|console\./,
      );
    }
  });
});

describe("readout switch", () => {
  test("?voiceDebug=1 (or true) opens it; anything else does not", () => {
    expect(isVoiceDebugQuery("?voiceDebug=1")).toBe(true);
    expect(isVoiceDebugQuery("?a=b&voiceDebug=true")).toBe(true);
    expect(isVoiceDebugQuery("?voiceDebug=0")).toBe(false);
    expect(isVoiceDebugQuery("?debug=1")).toBe(false);
    expect(isVoiceDebugQuery("")).toBe(false);
  });
});

describe("endpointing pieces", () => {
  const cfg = {
    ...ENDPOINT_DEFAULTS,
    silenceMs: 2200,
    threshold: 0.012,
    noSpeechMs: 10_000,
    maxMs: 15_000,
  };

  test("the quiet window never exceeds the old fixed value", () => {
    const e = new Endpointer(cfg, 0);
    e.longestPauseMs = 5000;
    expect(e.windowMs()).toBe(2200);
    const e2 = new Endpointer({ ...cfg, silenceMs: 1400 }, 0);
    expect(e2.windowMs()).toBeLessThanOrEqual(1400);
  });

  test("the voice level rises above steady noise but is capped, and is the old level in a quiet room", () => {
    const quiet = new Endpointer(cfg, 0);
    quiet.push(0.002, 85);
    expect(quiet.levelThreshold()).toBe(0.012);
    const loud = new Endpointer(cfg, 0);
    loud.push(0.02, 85);
    expect(loud.levelThreshold()).toBeGreaterThan(0.03);
    const veryLoud = new Endpointer(cfg, 0);
    veryLoud.push(0.5, 85);
    expect(veryLoud.levelThreshold()).toBe(cfg.maxThreshold);
  });

  test("trimToSpeech keeps half a second either side and leaves a no-voice recording alone", () => {
    const block = () => new Float32Array(4096);
    const chunks = Array.from({ length: 60 }, block); // ~5.1 s at 48 kHz
    const voiced = chunks.map((_, i) => i >= 25 && i <= 34);
    const out = trimToSpeech(chunks, voiced, 48000);
    // 10 voiced blocks + 6 before + 6 after (0.5 s = 5.9 blocks, rounded up)
    expect(out.length).toBe(10 + 6 + 6);
    expect(
      trimToSpeech(
        chunks,
        chunks.map(() => false),
        48000,
      ),
    ).toBe(chunks);
    const edge = trimToSpeech(
      chunks,
      chunks.map((_, i) => i < 5),
      48000,
    );
    expect(edge.length).toBe(5 + 6);
  });
});
