// Web-only voice latency work (RestPilot worker 2): the Companion TAP turn's late cue, the smaller
// first TTS chunk, the client allowance preflight, the default-OFF on-device recognition path with
// its automatic fallback, and the extra counts in the ?voiceDebug=1 panel.
//   bun test tests/voice-first-sound.test.ts
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { CHUNKER_DEFAULTS, StreamingChunker, planChunks } from "../src/lib/companion/speech-chunker";
import { LATE_CUES, LATE_CUE_AFTER_MS, createLateCue } from "../src/lib/voice/late-cue";
import {
  AI_COACH_HOLD_UNITS,
  PREFLIGHT_MAX_AGE_MS,
  voicePreflight,
  type AllowanceSnapshot,
} from "../src/lib/ai/allowance";
import { LocalMic, type NativeFaultStage, type Recognizer } from "../src/lib/voice/native-recognition";
import {
  NATIVE_STT_KEY,
  createNativeSttStats,
  pickCapturePath,
  readNativeSttFlag,
  writeNativeSttFlag,
} from "../src/lib/voice/native-stt-flag";
import {
  createTimingStore,
  medianByKind,
  turnCounts,
  turnTable,
} from "../src/lib/companion/voice-timing";

const read = (f: string) => readFileSync(new URL(`../${f}`, import.meta.url), "utf8");

// ---------------------------------------------------------------------------------------------
// (2) the first TTS chunk is capped near 70 characters
// ---------------------------------------------------------------------------------------------
describe("first TTS chunk", () => {
  const LONG =
    "When you wake up in the middle of the night you should resist the urge to check the clock because watching it only raises your heart rate and keeps you awake for longer than you need";

  test("the cap is 70, with a small allowance so a sentence a few words over is not split", () => {
    expect(CHUNKER_DEFAULTS.firstMaxChars).toBe(70);
    const sliver = CHUNKER_DEFAULTS.firstSliverChars;
    expect(sliver).toBeLessThanOrEqual(15);
    // a sentence just over the cap stays whole: its tail would cost a request of its own
    const barely = "A sentence about warm tea that is long enough to stand alone as a chunk.";
    expect(barely.length).toBeGreaterThan(70);
    expect(planChunks(barely).map((c) => c.text)).toEqual([barely]);
  });

  test("a long first sentence is cut near 70 characters at a space, never mid-word, and nothing is lost", () => {
    const chunks = planChunks(LONG);
    expect(LONG.length).toBeGreaterThan(150);
    expect(chunks[0].text.length).toBeLessThanOrEqual(70);
    expect(chunks[0].text.length).toBeGreaterThan(40);
    expect(LONG.startsWith(chunks[0].text + " ")).toBe(true); // cut on a word boundary
    expect(chunks.map((c) => c.text).join(" ")).toBe(LONG);
    // only the HEAD uses the small cap: the rest is not shredded into 70-character requests
    expect(chunks.length).toBeLessThanOrEqual(3);
    for (const c of chunks.slice(1)) expect(c.text.length).toBeLessThanOrEqual(CHUNKER_DEFAULTS.maxChars);
  });

  test("the streaming chunker gives the same first chunk token by token", () => {
    const c = new StreamingChunker();
    const out: string[] = [];
    for (const word of (LONG + ".").split(/(?<= )/)) out.push(...c.push(word).map((x) => x.text));
    out.push(...c.flush().map((x) => x.text));
    expect(out[0].length).toBeLessThanOrEqual(70);
    expect(out.join(" ")).toBe(LONG + ".");
  });

  test("sentence boundaries are kept: short sentences are not cut, a comma cut is preferred", () => {
    const two = planChunks("That sounds like a rough night, and I'm glad you told me about it. Rest now.");
    expect(two[0].text).toBe("That sounds like a rough night, and I'm glad you told me about it.");
    const clause = planChunks(
      "When you wake up in the middle of the night, resist the urge to check the time, because watching it raises your heart rate.",
    );
    expect(clause[0].text.length).toBeLessThanOrEqual(70);
    expect(/[,;:]$/.test(clause[0].text)).toBe(true);
  });
});

// ---------------------------------------------------------------------------------------------
// (1) the late cue: timing, idempotence, never over an audible reply
// ---------------------------------------------------------------------------------------------
function fakeTimers() {
  let now = 0;
  let id = 0;
  const pending = new Map<number, { fn: () => void; at: number }>();
  return {
    setTimeout: (fn: () => void, ms: number) => (pending.set(++id, { fn, at: now + ms }), id),
    clearTimeout: (h: unknown) => void pending.delete(h as number),
    advance(ms: number) {
      now += ms;
      for (const [h, t] of [...pending]) {
        if (t.at <= now) {
          pending.delete(h);
          t.fn();
        }
      }
    },
    get pending() {
      return pending.size;
    },
  };
}

describe("late cue on Companion tap turns", () => {
  test("silent just before the delay, spoken exactly once at it, never again for the same arm", () => {
    const t = fakeTimers();
    const spoken: string[] = [];
    const cue = createLateCue({ speak: (x) => spoken.push(x), ...t, random: () => 0 });
    cue.arm();
    t.advance(LATE_CUE_AFTER_MS - 1);
    expect(spoken).toEqual([]);
    t.advance(1);
    expect(spoken).toEqual([LATE_CUES[0]]);
    t.advance(60_000);
    cue.cancel();
    cue.cancel(); // idempotent
    t.advance(60_000);
    expect(spoken).toHaveLength(1);
  });

  test("cancel before the delay (reply on its way) means no cue at all, and no timer is left", () => {
    const t = fakeTimers();
    const spoken: string[] = [];
    const cue = createLateCue({ speak: (x) => spoken.push(x), ...t });
    cue.arm();
    cue.cancel();
    cue.cancel();
    expect(t.pending).toBe(0);
    t.advance(60_000);
    expect(spoken).toEqual([]);
    expect(cue.fired).toBe(false);
  });

  test("re-arming leaves one timer and one cue, not two", () => {
    const t = fakeTimers();
    const spoken: string[] = [];
    const cue = createLateCue({ speak: (x) => spoken.push(x), ...t });
    cue.arm();
    cue.arm();
    expect(t.pending).toBe(1);
    t.advance(LATE_CUE_AFTER_MS);
    expect(spoken).toHaveLength(1);
  });

  test("the cue never plays when the reply is already audible, even if no event cancelled it", () => {
    const t = fakeTimers();
    const spoken: string[] = [];
    let replyAudible = false;
    const cue = createLateCue({
      speak: (x) => spoken.push(x),
      ...t,
      isReplyAudible: () => replyAudible,
    });
    cue.arm();
    t.advance(1000);
    replyAudible = true; // the reply started, the cancel has not run yet
    t.advance(LATE_CUE_AFTER_MS);
    expect(spoken).toEqual([]);
    expect(cue.fired).toBe(false);
    // and a later turn that is really late still gets its cue
    replyAudible = false;
    cue.arm();
    t.advance(LATE_CUE_AFTER_MS);
    expect(spoken).toHaveLength(1);
    expect(cue.fired).toBe(true);
  });

  test("the cue lines are short and device-voice only in the Companion wiring", () => {
    expect(LATE_CUES.every((c) => c.length < 40)).toBe(true);
    const page = read("src/routes/companion.tsx");
    expect(page).toMatch(
      /createLateCue\(\{[\s\S]*?speakQueued\(text, \{ source: "assistant_reply", deviceOnly: true \}\)[\s\S]*?isReplyAudible: \(\) => isReplyPlaying\(\)/,
    );
  });

  test("armed for tap turns only, dropped on every non-reply exit and when the first reply chunk is queued", () => {
    const page = read("src/routes/companion.tsx");
    // armed in transcribeAndSend, and only when it is not a hands-free (in-loop) turn
    expect(page).toMatch(/if \(!inLoop\) \{\s*cueSpokenRef\.current = false;\s*tapCueRef\.current\?\.arm\(\);/);
    expect((page.match(/tapCueRef\.current\?\.arm\(\)/g) ?? []).length).toBe(1);
    // the first real chunk drops a cue that has not started; a cue already speaking is not cut
    expect(page).toMatch(/if \(segment\) \{\s*\/\/[^\n]*\n\s*tapCueRef\.current\?\.cancel\(\);/);
    expect(page).toMatch(/if \(!cueSpokenRef\.current\) beginSpeakTurn\(\);/);
    // every exit: stop, reset, unmount, refusal, failure, spoken notices and the finally block
    expect(page).toMatch(/function handleStop\(\) \{[\s\S]*?tapCueRef\.current\?\.cancel\(\)/);
    expect(page).toMatch(/function handleHardReset\(\) \{[\s\S]*?tapCueRef\.current\?\.cancel\(\)/);
    expect(page).toMatch(/async function speakIfEnabled[\s\S]*?tapCueRef\.current\?\.cancel\(\)/);
    expect(page).toMatch(/tapCueRef\.current\?\.cancel\(\);\s*cueSpokenRef\.current = false;\s*\/\/ A stale call/);
  });

  test("a device-voice cue is never timed as the turn's first reply sound", () => {
    const speak = read("src/lib/companion/speak.ts");
    expect(speak).toMatch(/const isReply = !chunk\.meta\?\.deviceOnly;/);
    expect(speak).toMatch(/if \(isReply\) markVoice\("playback_start"\);/);
    expect(speak).toMatch(/\} else if \(isReply\) \{\s*markVoice\("playback_start"\);/);
  });
});

// ---------------------------------------------------------------------------------------------
// (3) allowance preflight: refuse locally BEFORE recording when less than one reply's hold is left
// ---------------------------------------------------------------------------------------------
const NOW = Date.parse("2026-12-23T12:00:00Z");
function snap(over: Partial<AllowanceSnapshot> = {}): AllowanceSnapshot {
  return {
    unlimited: false,
    role: null,
    plan: "capped",
    remaining: 1500,
    cap: 15_000,
    windowHours: 24,
    nextFreeAt: new Date(NOW + 3 * 3_600_000).toISOString(),
    nextFreeUnits: 3000,
    state: "low",
    checkedAt: new Date(NOW - 30_000).toISOString(),
    ...over,
  };
}

describe("voice preflight", () => {
  test("refuses with the honest message when 1..2199 units are left, and records nothing", () => {
    for (const remaining of [1, 50, 1500, AI_COACH_HOLD_UNITS - 1]) {
      const r = voicePreflight(snap({ remaining }), { now: NOW, timeZone: "UTC", locale: "en-US" });
      expect(r.blocked).toBe(true);
      if (r.blocked) {
        expect(r.left).toBe(remaining);
        expect(r.message).toContain("Not enough AI allowance left to start a new voice reply.");
        expect(r.message).toContain("Nothing was recorded.");
        expect(r.message).toContain("More frees up at");
      }
    }
  });

  test("the boundary is exactly the server's hold: 2200 left is allowed, 2199 is not", () => {
    expect(AI_COACH_HOLD_UNITS).toBe(2200);
    expect(voicePreflight(snap({ remaining: 2200 }), { now: NOW }).blocked).toBe(false);
    expect(voicePreflight(snap({ remaining: 2199 }), { now: NOW }).blocked).toBe(true);
    expect(voicePreflight(snap({ remaining: 15_000 }), { now: NOW }).blocked).toBe(false);
  });

  test("used up (0 left) is refused with its own wording", () => {
    const r = voicePreflight(snap({ remaining: 0, state: "exhausted" }), { now: NOW });
    expect(r.blocked).toBe(true);
    if (r.blocked) expect(r.message).toContain("AI allowance is used up for now.");
  });

  test("never refuses without a trustworthy snapshot: the server stays the authority", () => {
    expect(voicePreflight(null, { now: NOW }).blocked).toBe(false); // still checking / errored
    expect(voicePreflight(undefined, { now: NOW }).blocked).toBe(false);
    expect(
      voicePreflight(snap({ unlimited: true, role: "tester", remaining: null, plan: "unlimited" }), { now: NOW })
        .blocked,
    ).toBe(false);
    // an old snapshot
    const old = new Date(NOW - PREFLIGHT_MAX_AGE_MS - 1000).toISOString();
    expect(voicePreflight(snap({ checkedAt: old }), { now: NOW }).blocked).toBe(false);
    // units were due to free up since the snapshot: let the server decide
    const past = new Date(NOW - 1000).toISOString();
    expect(voicePreflight(snap({ nextFreeAt: past }), { now: NOW }).blocked).toBe(false);
    // garbage
    expect(voicePreflight(snap({ checkedAt: "not a time" }), { now: NOW }).blocked).toBe(false);
    expect(voicePreflight(snap({ remaining: Number.NaN }), { now: NOW }).blocked).toBe(false);
  });

  test("wired before the microphone opens, and into the hands-free gate; limits untouched", () => {
    const page = read("src/routes/companion.tsx");
    const pre = page.indexOf("const preflight = voicePreflight(peekAllowanceSnapshot());");
    const mic = page.indexOf("await micStart(", pre);
    expect(pre).toBeGreaterThan(0);
    expect(mic).toBeGreaterThan(pre);
    expect(page.slice(pre, mic)).toMatch(/if \(preflight\.blocked\) \{\s*toast\(preflight\.message, MIC_TOAST\);\s*return;/);
    // the server numbers are the ones already in use (values unchanged)
    const allowance = read("src/lib/ai/allowance.ts");
    expect(allowance).toMatch(/export const AI_COACH_HOLD_UNITS = 2200;/);
    expect(allowance).toMatch(/export const AI_ALLOWANCE_DEFAULT_CAP = 15_000;/);
  });
});

// ---------------------------------------------------------------------------------------------
// (4) on-device recognition: default OFF, tap turns only, automatic fallback on any fault
// ---------------------------------------------------------------------------------------------
function memoryStorage(initial: Record<string, string> = {}) {
  const m = new Map(Object.entries(initial));
  return {
    getItem: (k: string) => m.get(k) ?? null,
    setItem: (k: string, v: string) => void m.set(k, v),
    removeItem: (k: string) => void m.delete(k),
  };
}

describe("native recognition flag and routing", () => {
  test("default OFF; on only for the exact value; blocked storage is off, never an error", () => {
    expect(readNativeSttFlag(memoryStorage())).toBe(false);
    expect(readNativeSttFlag(memoryStorage({ [NATIVE_STT_KEY]: "true" }))).toBe(false);
    expect(readNativeSttFlag(memoryStorage({ [NATIVE_STT_KEY]: "1" }))).toBe(true);
    expect(readNativeSttFlag(null)).toBe(false);
    const throwing = {
      getItem: () => {
        throw new Error("blocked");
      },
      setItem: () => {
        throw new Error("blocked");
      },
      removeItem: () => {
        throw new Error("blocked");
      },
    };
    expect(readNativeSttFlag(throwing)).toBe(false);
    expect(writeNativeSttFlag(true, throwing)).toBe(false);
    expect(writeNativeSttFlag(true, null)).toBe(false);
    const s = memoryStorage();
    expect(writeNativeSttFlag(true, s)).toBe(true);
    expect(readNativeSttFlag(s)).toBe(true);
    expect(writeNativeSttFlag(false, s)).toBe(true);
    expect(readNativeSttFlag(s)).toBe(false);
  });

  test("the native path needs the ask (tap turns), the flag, no earlier fault and the bridge", () => {
    const all = { asked: true, flagOn: true, faulted: false, bridge: true };
    expect(pickCapturePath(all)).toBe("native");
    expect(pickCapturePath({ ...all, asked: false })).toBe("web"); // hands-free restarts
    expect(pickCapturePath({ ...all, asked: undefined })).toBe("web");
    expect(pickCapturePath({ ...all, flagOn: false })).toBe("web"); // default
    expect(pickCapturePath({ ...all, faulted: true })).toBe("web"); // after any fault
    expect(pickCapturePath({ ...all, bridge: false })).toBe("web"); // browser / no plugin
  });

  test("the page asks for it on tap turns only; hands-free restarts never do", () => {
    const page = read("src/routes/companion.tsx");
    expect(page).toMatch(/await micStart\(\(blob, meta\) => handleCaptureRef\.current\(blob, meta\), \{ native: !handsFree \}\)/);
    expect(page).toMatch(/useCompanionMic\(\s*useMicRecorder\(/);
    // the hands-free loop opens the recorder through openCapture(...) with no native option
    expect(page).toMatch(/return openCapture\(loopRef\.current!, micApiRef\.current, \(blob, meta\) =>\s*handleCaptureRef\.current\(blob, meta\),\s*\);/);
    // an on-device transcript is never uploaded: transcribeAndSend skips /api/stt for it
    expect(page).toMatch(/if \(localText === undefined\) \{[\s\S]*?aiFetch\("\/api\/stt"/);
  });

  test("the default-OFF switch exists only in the voiceDebug panel", () => {
    const panel = read("src/components/companion/VoiceTimingReadout.tsx");
    expect(panel).toMatch(/data-testid="native-stt-switch"/);
    expect(panel).toMatch(/default off/);
    for (const f of ["src/routes/companion.tsx", "src/routes/settings.companion.tsx"]) {
      expect(read(f)).not.toMatch(/writeNativeSttFlag/);
    }
  });

  test("the StoreKit parts of the candidate line are not here", () => {
    for (const f of [
      "src/lib/voice/native-recognition.ts",
      "src/lib/voice/useCompanionMic.ts",
      "src/lib/voice/native-stt-flag.ts",
    ]) {
      const code = read(f).replace(/\/\/[^\n]*/g, "").replace(/\/\*[\s\S]*?\*\//g, "");
      expect(code).not.toMatch(/StoreKit|storekit|RevenueCat|purchase/i);
    }
  });
});

function recognizer(script: Record<string, () => unknown>) {
  const calls: string[] = [];
  const call = async (method: string) => {
    calls.push(method);
    const f = script[method];
    if (!f) return undefined;
    return f();
  };
  return { call: call as Recognizer, calls };
}

function mic(script: Record<string, () => unknown>) {
  const { call, calls } = recognizer(script);
  const faults: NativeFaultStage[] = [];
  const replies: Array<{ blob: unknown; text?: string }> = [];
  let time = 1;
  const m = new LocalMic(
    call,
    () => true,
    () => {},
    () => time,
    (stage) => faults.push(stage),
  );
  const start = () =>
    m.start((blob, meta) => replies.push({ blob, text: meta.localText }), "en-US");
  return { m, calls, faults, replies, start, tick: (ms: number) => (time += ms) };
}

describe("native recognition falls back on any fault", () => {
  test("prepare throws before recording: the tap is handed to the network path, fault reported", async () => {
    const s = mic({
      prepare: () => {
        throw new Error("plugin missing");
      },
    });
    expect(await s.start()).toBe("fallback");
    expect(s.faults).toEqual(["prepare"]);
    expect(s.m.state).toBe("idle"); // nothing left open, no error state for the user
    expect(s.replies).toEqual([]);
  });

  test("begin throws before recording: fallback, fault reported, native session discarded", async () => {
    const s = mic({
      prepare: () => ({ available: true }),
      begin: () => {
        throw new Error("audio session busy");
      },
    });
    expect(await s.start()).toBe("fallback");
    expect(s.faults).toEqual(["begin"]);
    expect(s.calls).toContain("discard");
    expect(s.m.state).toBe("idle");
  });

  test("the recogniser is simply unavailable: fallback without a fault", async () => {
    const s = mic({ prepare: () => ({ available: false }) });
    expect(await s.start()).toBe("fallback");
    expect(s.faults).toEqual([]);
    expect(s.calls).not.toContain("begin");
  });

  test("a fault while capturing ends in the error state, reports it, and sends nothing", async () => {
    let polls = 0;
    const s = mic({
      prepare: () => ({ available: true }),
      begin: () => undefined,
      poll: () => {
        polls++;
        throw new Error("lost");
      },
    });
    await s.start();
    await Bun.sleep(150);
    expect(polls).toBeGreaterThan(0);
    expect(s.m.state).toBe("error");
    expect(s.faults).toEqual(["capture"]);
    expect(s.replies).toEqual([]);
  });

  test("a fault in finish() reports it and never submits a half transcript", async () => {
    const s = mic({
      prepare: () => ({ available: true }),
      begin: () => undefined,
      poll: () => ({ partial: "hello", frames: [{ rms: 0.05, ms: 10 }] }),
      finish: () => {
        throw new Error("no final result");
      },
    });
    await s.start();
    await s.m.stop();
    expect(s.m.state).toBe("error");
    expect(s.faults).toEqual(["finish"]);
    expect(s.replies).toEqual([]);
  });

  test("a prepare that never answers is cut by the watchdog and reported (no hang)", async () => {
    const realSet = globalThis.setTimeout;
    const timers: Array<{ fn: () => void; ms: number }> = [];
    (globalThis as { setTimeout: unknown }).setTimeout = ((fn: () => void, ms: number) => {
      timers.push({ fn, ms });
      return timers.length;
    }) as unknown as typeof setTimeout;
    try {
      const s = mic({ prepare: () => new Promise(() => {}) });
      void s.start();
      await Promise.resolve();
      const dog = timers.find((t) => t.ms === 60000);
      expect(dog).toBeDefined();
      dog!.fn();
      expect(s.m.state).toBe("error");
      expect(s.faults).toEqual(["prepare"]);
    } finally {
      (globalThis as { setTimeout: unknown }).setTimeout = realSet;
    }
  });

  test("a working capture delivers the on-device words with no audio", async () => {
    const s = mic({
      prepare: () => ({ available: true }),
      begin: () => undefined,
      poll: () => ({ partial: "hi", frames: [{ rms: 0.05, ms: 10 }] }),
      finish: () => ({ text: " Good morning " }),
    });
    await s.start();
    await s.m.stop();
    expect(s.replies).toEqual([{ blob: null, text: "Good morning" }]);
    expect(s.faults).toEqual([]);
  });

  test("counts: a fault marks the visit network-only; reset clears", () => {
    const st = createNativeSttStats();
    let seen = 0;
    const off = st.subscribe(() => seen++);
    st.noteUsed();
    st.noteFellBack();
    expect(st.get()).toMatchObject({ used: 1, fellBack: 1, networkOnly: false });
    st.noteFault("begin");
    expect(st.get().networkOnly).toBe(true);
    expect(st.get().faults.begin).toBe(1);
    expect(seen).toBe(3);
    off();
    st.reset();
    expect(st.get()).toMatchObject({ used: 0, fellBack: 0, networkOnly: false });
    expect(seen).toBe(3);
  });
});

// ---------------------------------------------------------------------------------------------
// (6) panel counts: stage breakdown rows, tap vs hands-free, no-sound turns, path, cue (numbers only)
// ---------------------------------------------------------------------------------------------
describe("voice timing panel counts", () => {
  function clock() {
    let t = 0;
    return { now: () => t, adv: (d: number) => (t += d) };
  }
  function full(
    store: ReturnType<typeof createTimingStore>,
    c: ReturnType<typeof clock>,
    kind: "tap" | "hands_free",
    extra: { sttPath?: "native" | "network"; lateCue?: boolean; clip?: number } = {},
  ) {
    store.beginTurn(kind, c.now());
    store.mark("recorder_stopped", c.adv(1500));
    store.mark("stt_request_start", c.adv(20));
    store.annotate({ sttPath: extra.sttPath, lateCue: extra.lateCue });
    store.mark("stt_response", c.adv(600));
    store.markAiRequest(c.adv(20));
    store.mark("ai_first_token", c.adv(700));
    store.mark("tts_first_request", c.adv(30));
    store.mark("tts_first_audio_byte", c.adv(extra.clip ?? 500));
    store.mark("playback_start", c.adv(40));
  }

  test("each completed row has endpoint wait, STT, AI, TTS clip and playback start (Play)", () => {
    const c = clock();
    const s = createTimingStore({ now: c.now });
    full(s, c, "tap");
    const [row] = turnTable(s.turns());
    expect(row.endpoint).toBe(1500);
    expect(row.stt).toBe(600); // request start to response
    expect(row.aiFirstToken).toBe(700);
    expect(row.tts).toBe(500);
    expect(row.play).toBe(40);
  });

  test("counts say how many turns had no first sound, by kind, by STT path, and cue plays", () => {
    const c = clock();
    const s = createTimingStore({ now: c.now });
    full(s, c, "tap", { sttPath: "native", lateCue: true });
    full(s, c, "tap", { sttPath: "network" });
    full(s, c, "hands_free", { sttPath: "network", clip: 900 });
    s.beginTurn("tap", c.now()); // refused / silent: never reaches a sound
    const n = turnCounts(s.turns());
    expect(n).toEqual({
      total: 4,
      withSound: 3,
      noSound: 1,
      byKind: { tap: 3, hands_free: 1, typed: 0 },
      nativeStt: 1,
      networkStt: 2,
      lateCue: 1,
    });
    const k = medianByKind(s.turns());
    expect(k.tap?.n).toBe(2);
    expect(k.hands_free?.n).toBe(1);
    expect(k.typed).toBeUndefined();
  });

  test("a stored turn still carries only numbers and short labels (no text or audio)", () => {
    const c = clock();
    const s = createTimingStore({ now: c.now });
    full(s, c, "tap", { sttPath: "native", lateCue: true });
    const t = s.turns()[0];
    expect(Object.keys(t).sort()).toEqual(["endReason", "firstOfSession", "kind", "lateCue", "marks", "n", "sttPath"]);
    expect(t.sttPath).toBe("native");
    expect(t.lateCue).toBe(true);
    const src = read("src/lib/companion/voice-timing.ts");
    expect(src).not.toMatch(/\bfetch\(|sendBeacon|localStorage/);
  });
});
