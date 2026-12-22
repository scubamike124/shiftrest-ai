// Voice timing store (issue #108): stage maths, ring buffer, p50/p95, privacy.
//   bun test tests/voice-timing.test.ts
import { describe, expect, test } from "bun:test";
import {
  FIRST_SOUND_TARGET_MS,
  PANEL_TURNS,
  createTimingStore,
  durationsOf,
  latencySummary,
  medianOf,
  worstOf,
  turnTable,
  percentile,
  readoutRows,
  slowestStage,
  statsOf,
  summaryLine,
  type TimingStore,
} from "../src/lib/companion/voice-timing";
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

describe("Voice timing panel: last 10 turns, median and worst", () => {
  test("median and worst helpers: odd, even, single, empty", () => {
    expect(medianOf([3000, 1000, 2000])).toBe(2000);
    expect(medianOf([1000, 2000, 3000, 4000])).toBe(2500);
    expect(medianOf([1234])).toBe(1234);
    expect(medianOf([])).toBeNull();
    expect(worstOf([900, 4100, 2000])).toBe(4100);
    expect(worstOf([])).toBeNull();
  });

  test("the table has one row per completed turn with endpoint, STT, AI first token, TTS clip and first sound", () => {
    const c = clock();
    const store = createTimingStore({ now: c.now });
    turn(store, c, { end: 1500, stt: 700, tok: 800, clip: 900, tts1: 50, hand: 30, snd: 40 });
    const [row] = turnTable(store.turns());
    expect(row.n).toBe(1);
    expect(row.endpoint).toBe(1500);
    expect(row.stt).toBe(700);
    expect(row.aiFirstToken).toBe(800);
    expect(row.tts).toBe(900);
    // end of speech to first sound = 1500 + 700 + 30 + 800 + 50 + 900 + 40
    expect(row.firstSound).toBe(4020);
    // without the silence wait: what the pipeline itself cost
    expect(row.afterEndpoint).toBe(2520);
  });

  test("only completed turns and only the last 10; oldest first", () => {
    const c = clock();
    const store = createTimingStore({ now: c.now });
    for (let i = 0; i < 12; i++) turn(store, c, { snd: 100 + i });
    // an unfinished turn (no sound yet) is not a row
    store.beginTurn("tap", c.now());
    const rows = turnTable(store.turns());
    expect(PANEL_TURNS).toBe(10);
    expect(rows).toHaveLength(10);
    expect(rows[0].n).toBe(3);
    expect(rows[9].n).toBe(12);
  });

  test("median and worst over the last 10, against the 3 s target", () => {
    const c = clock();
    const store = createTimingStore({ now: c.now });
    // first sounds of 1 s .. 10 s via the clip stage; every other stage fixed at 0
    for (let i = 1; i <= 10; i++) {
      turn(store, c, { end: 0, stt: 0, hand: 0, tok: 0, tts1: 0, clip: i * 1000, snd: 0 });
    }
    const s = latencySummary(store.turns());
    expect(s.n).toBe(10);
    expect(s.median).toBe(5500);
    expect(s.worst).toBe(10_000);
    expect(s.targetMs).toBe(FIRST_SOUND_TARGET_MS);
    expect(s.withinTarget).toBe(false);
  });

  test("a fast session is within target; the silence wait can be read separately", () => {
    const c = clock();
    const store = createTimingStore({ now: c.now });
    for (let i = 0; i < 10; i++) {
      turn(store, c, { end: 1500, stt: 500, hand: 20, tok: 400, tts1: 30, clip: 400, snd: 30 });
    }
    const s = latencySummary(store.turns());
    expect(s.median).toBe(2880);
    expect(s.worst).toBe(2880);
    expect(s.withinTarget).toBe(true);
    expect(s.medianAfterEndpoint).toBe(1380);
  });

  test("no completed turn: no numbers invented", () => {
    const store = createTimingStore({ now: () => 0 });
    const s = latencySummary(store.turns());
    expect(s).toMatchObject({ n: 0, median: null, worst: null, withinTarget: null });
    expect(turnTable(store.turns())).toEqual([]);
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

test("capture server components separately from local sound without retaining headers", async () => {
  const { captureServerTiming } = await import("../src/lib/companion/voice-timing");
  const store = createTimingStore({now:()=>0});
  store.beginTurn("tap", 0);
  captureServerTiming("stt", new Headers({"server-timing":"prepare;dur=100, upstream;dur=400, usage;dur=80, ignored;desc=private"}),store);
  store.mark("ai_first_token", 2020);
  store.mark("local_requested", 2170);
  store.mark("local_started", 2280);
  store.mark("playback_start", 2281);
  const t = store.turns()[0];
  expect(t.server?.stt).toEqual({prepare:100,upstream:400,usage:80});
  expect(JSON.stringify(t)).not.toContain("private");
  expect(durationsOf(t).local_start).toBe(110);
  expect(durationsOf(t).time_to_first_sound).toBe(2281);
  expect(durationsOf(t).tts_clip).toBeUndefined();
});
