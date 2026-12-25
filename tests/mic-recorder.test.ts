// Real useMicRecorder code against a fake `react` (hooks as plain refs) and a fake
// getUserMedia / AudioContext. Proves the start/cancel token rules, the bounded
// AudioContext resume and the single shared stream. Not a phone test.
//
//   bun test tests/mic-recorder.test.ts
import { beforeAll, beforeEach, describe, expect, mock, test } from "bun:test";

// ── minimal hooks ─────────────────────────────────────────────────────
type Slot = { v: unknown };
let slots: Slot[] = [];
let idx = 0;
mock.module("react", () => {
  return {
    useState: (init: unknown) => {
      const s = (slots[idx] ??= { v: typeof init === "function" ? (init as () => unknown)() : init });
      idx++;
      return [s.v, (n: unknown) => void (s.v = n)];
    },
    useRef: (init: unknown) => {
      const s = (slots[idx] ??= { v: { current: init } });
      idx++;
      return s.v as { current: unknown };
    },
    useCallback: (fn: unknown) => fn,
    useEffect: () => {},
  };
});

// ── fakes ─────────────────────────────────────────────────────────────
class FakeTrack {
  enabled = true;
  readyState = "live";
  stop() {
    this.readyState = "ended";
  }
}
class FakeStream {
  tracks = [new FakeTrack()];
  getAudioTracks() {
    return this.tracks;
  }
  getTracks() {
    return this.tracks;
  }
}
let streams: FakeStream[] = [];
let gumResolvers: Array<() => void> = [];
let gumRejecters: Array<(e: unknown) => void> = [];
let gumCalls = 0;
let resumeResolvers: Array<() => void> = [];
let navUA = "iPhone Safari";
let permState: string | null = null;
let gumInstant = true;
let ctxState = "running";
let resumeBehaviour: "ok" | "hang" | "stay" | "manual" = "ok";
// A real graph delivers its first frame shortly after it is connected; start() now waits for it
// ("listening" only when samples flow). `autoFrame = false` simulates a graph that never delivers one.
let autoFrame = true;
const silentFrame = () => ({ inputBuffer: { getChannelData: () => new Float32Array(4096) } });
class FakeProc {
  onaudioprocess: ((e: unknown) => void) | null = null;
  connect() {
    if (autoFrame) setTimeout(() => this.onaudioprocess?.(silentFrame()), 0);
  }
  disconnect() {}
}
let procs: FakeProc[] = [];
class FakeCtx {
  sampleRate = 48000;
  destination = {};
  get state() {
    return ctxState;
  }
  resume() {
    if (resumeBehaviour === "hang") return new Promise<void>(() => {});
    if (resumeBehaviour === "manual") {
      return new Promise<void>((res) =>
        resumeResolvers.push(() => {
          ctxState = "running";
          res();
        }),
      );
    }
    if (resumeBehaviour === "ok") ctxState = "running";
    return Promise.resolve();
  }
  close() {}
  createMediaStreamSource() {
    return { connect() {}, disconnect() {} };
  }
  createScriptProcessor() {
    const p = new FakeProc();
    procs.push(p);
    return p;
  }
}

let useMicRecorder: typeof import("../src/lib/voice/useMicRecorder").useMicRecorder;
let RESUME_TIMEOUT_MS: number;
let MIC_START_FAILED_MESSAGE: string;
let MIC_AUDIO_PAUSED_MESSAGE: string;
beforeAll(async () => {
  (globalThis as Record<string, unknown>).window = { AudioContext: FakeCtx };
  const nav: Record<string, unknown> = {
    mediaDevices: {
      getUserMedia: () =>
        new Promise<FakeStream>((res, rej) => {
          gumCalls++;
          const s = new FakeStream();
          streams.push(s);
          if (gumInstant) res(s);
          else {
            gumResolvers.push(() => res(s));
            gumRejecters.push(rej);
          }
        }),
    },
    permissions: { query: async () => ({ state: permState ?? "prompt" }) },
  };
  Object.defineProperty(nav, "userAgent", { get: () => navUA });
  (globalThis as Record<string, unknown>).navigator = nav;
  const mod = await import("../src/lib/voice/useMicRecorder");
  useMicRecorder = mod.useMicRecorder;
  RESUME_TIMEOUT_MS = mod.RESUME_TIMEOUT_MS;
  MIC_START_FAILED_MESSAGE = mod.MIC_START_FAILED_MESSAGE;
  MIC_AUDIO_PAUSED_MESSAGE = mod.MIC_AUDIO_PAUSED_MESSAGE;
});

function mic(opts: Record<string, unknown> = {}) {
  slots = [];
  idx = 0;
  const call = () => {
    idx = 0;
    return useMicRecorder(opts) as ReturnType<typeof import("../src/lib/voice/useMicRecorder").useMicRecorder>;
  };
  const first = call();
  // hooks are stable closures over refs; state getters via the latest render
  return { api: first, render: call };
}
const tick = () => new Promise((r) => setTimeout(r, 0));

beforeEach(() => {
  procs = [];
  streams = [];
  gumResolvers = [];
  gumRejecters = [];
  gumCalls = 0;
  resumeResolvers = [];
  navUA = "iPhone Safari";
  permState = null;
  gumInstant = true;
  ctxState = "running";
  resumeBehaviour = "ok";
  autoFrame = true;
});

describe("useMicRecorder start/cancel tokens", () => {
  test("a normal start listens; cancel during 'requesting' aborts it and leaves the tracks muted", async () => {
    gumInstant = false;
    const { api } = mic();
    const p = api.start(() => {});
    expect(api.getState()).toBe("requesting");
    api.cancel();
    expect(api.getState()).toBe("idle");
    gumResolvers.shift()!();
    await p;
    expect(api.getState()).toBe("idle");
    expect(streams[0].tracks[0].enabled).toBe(false); // OS mic indicator off
  });

  test("item 3: a cancelled start that resumes later does not disable the NEW session's tracks", async () => {
    gumInstant = false;
    const { api } = mic();
    const a = api.start(() => {}); // permission prompt open
    api.cancel();
    const b = api.start(() => {}); // user taps again
    expect(streams.length).toBe(1); // ONE getUserMedia shared, no second (leaked) stream
    gumResolvers.shift()!();
    await a;
    await b;
    expect(api.getState()).toBe("listening");
    expect(streams[0].tracks[0].enabled).toBe(true);
    expect(streams[0].tracks[0].readyState).toBe("live");
  });

  test("item 3: release() while the prompt is open stops the late stream (no leaked live track)", async () => {
    gumInstant = false;
    const { api } = mic();
    const p = api.start(() => {});
    api.release();
    gumResolvers.shift()!();
    await p;
    expect(streams[0].tracks[0].readyState).toBe("ended");
    expect(api.getState()).toBe("idle"); // not stuck in "requesting"
  });

  test("release() during requesting, then a fresh start works", async () => {
    gumInstant = false;
    const { api } = mic();
    const a = api.start(() => {});
    api.release();
    expect(api.getState()).toBe("idle");
    gumResolvers.shift()!();
    await a;
    gumInstant = true;
    await api.start(() => {});
    expect(api.getState()).toBe("listening");
    expect(streams[streams.length - 1].tracks[0].readyState).toBe("live");
  });

  test("a getUserMedia rejection is shared by two concurrent starts, and a retry asks again", async () => {
    gumInstant = false;
    const { api } = mic();
    const a = api.start(() => {});
    api.cancel();
    const b = api.start(() => {});
    expect(gumCalls).toBe(1); // one shared request
    gumRejecters.shift()!(new DOMException("denied", "NotAllowedError"));
    await a;
    await b;
    expect(api.getState()).toBe("denied");
    // retry after the rejection: the shared promise was cleared, so it asks again and works
    gumInstant = true;
    await api.start(() => {});
    expect(gumCalls).toBe(2);
    expect(api.getState()).toBe("listening");
  });

  test("a stale start that resumes AFTER a newer one is already listening leaves its graph alone", async () => {
    const { api } = mic();
    await api.start(() => {});
    api.cancel();
    ctxState = "suspended";
    resumeBehaviour = "manual";
    const a = api.start(() => {}); // waits for resume
    await tick();
    api.cancel();
    const b = api.start(() => {}); // newer start waits for the same resume
    await tick();
    resumeResolvers.splice(0).forEach((r) => r());
    await a;
    await b;
    expect(api.getState()).toBe("listening");
    expect(streams[0].tracks[0].enabled).toBe(true);
  });

  test("the permission pre-check lands in 'denied' with a friendly message, never a raw code", async () => {
    navUA = "Mozilla/5.0 (X11; Linux) Chrome/120 Safari/537";
    permState = "denied";
    const { api, render } = mic();
    await api.start(() => {});
    expect(api.getState()).toBe("denied");
    const err = render().error;
    expect(err).toBe("Microphone permission denied.");
    expect(err).not.toMatch(/mic_permission_denied|audio_context|mic_released/);
  });
});

describe("useMicRecorder AudioContext resume", () => {
  test("item 2: a resume() that never settles fails start() within the timeout, tracks muted", async () => {
    const { api } = mic();
    await api.start(() => {}); // creates the context while running
    api.cancel();
    ctxState = "interrupted";
    resumeBehaviour = "hang";
    const t0 = Date.now();
    await api.start(() => {});
    expect(Date.now() - t0).toBeGreaterThanOrEqual(RESUME_TIMEOUT_MS - 50);
    expect(Date.now() - t0).toBeLessThan(RESUME_TIMEOUT_MS + 1500);
    expect(api.getState()).toBe("error");
    expect(streams[0].tracks[0].enabled).toBe(false);
  }, 10_000);

  test("an interrupted context that resumes is fine", async () => {
    const { api } = mic();
    await api.start(() => {});
    api.cancel();
    ctxState = "interrupted";
    resumeBehaviour = "ok";
    await api.start(() => {});
    expect(api.getState()).toBe("listening");
  });

  test("a context that stays suspended fails start() with a specific, honest message (never a raw code)", async () => {
    resumeBehaviour = "stay";
    ctxState = "suspended";
    const { api, render } = mic();
    await api.start(() => {});
    expect(api.getState()).toBe("error");
    expect(api.getFailure()).toBe("context_not_running");
    const err = render().error as string;
    expect(err).toBe(MIC_AUDIO_PAUSED_MESSAGE);
    expect(err).not.toMatch(/audio_context_not_running/);
    expect(MIC_START_FAILED_MESSAGE).toBe("Couldn't start the microphone. Tap to try again.");
  });
});


// ── auto stop: adaptive quiet window, noise floor, silence trimming, timing marks ──
// The real hook with a fake clock; blocks are fed by hand (4096 samples at 48 kHz = 85.3 ms).
// Not a phone test: the thresholds were chosen from the code's own numbers, not measured on an iPhone.
describe("useMicRecorder auto stop (adaptive endpointing, issue #108)", () => {
  const BLOCK = 4096;
  const BLOCK_MS = (BLOCK / 48000) * 1000;
  const COMPANION = { silenceMs: 2200, maxMs: 15_000, noSpeechMs: 10_000, timing: true };
  const wavSeconds = (b: Blob | null) => (b ? (b.size - 44) / 2 / 16000 : 0);

  async function session(opts: Record<string, unknown> = COMPANION) {
    let t = 1000;
    const { voiceTiming } = await import("../src/lib/companion/voice-timing");
    voiceTiming.clear();
    const { api } = mic({ ...opts, now: () => t });
    let stopped: { blob: Blob | null; meta: { heardVoice: boolean; reason?: string } } | null = null;
    await api.start((blob, meta) => {
      stopped = { blob, meta };
    });
    const proc = procs[procs.length - 1];
    /** Feeds blocks of constant level for `ms`; returns ms fed before the recorder stopped. */
    const feed = (level: number, ms: number): number => {
      let fed = 0;
      while (fed < ms && !stopped) {
        const data = new Float32Array(BLOCK);
        // a constant offset has the requested RMS
        data.fill(level);
        t += BLOCK_MS;
        fed += BLOCK_MS;
        proc.onaudioprocess!({ inputBuffer: { getChannelData: () => data } });
      }
      return fed;
    };
    return { api, feed, voiceTiming, now: () => t, stall: (ms: number) => { t += ms; }, result: () => stopped };
  }

  // Early transcription: started during the quiet wait, for the very recording delivered at the end.
  function early() {
    const sent: Blob[] = [];
    let drops = 0;
    return { sent, drops: () => drops, early: { start: (b: Blob) => void sent.push(b), drop: () => void drops++ } };
  }
  const bytes = async (b: Blob) => new Uint8Array(await b.arrayBuffer());

  test("early transcription: sent once about 0.6 s after the last word, identical to the final recording", async () => {
    const e = early();
    const s = await session({ ...COMPANION, early: e.early });
    s.feed(0.002, 1000);
    s.feed(0.12, 2000);
    s.feed(0.002, 550);
    expect(e.sent.length).toBe(0);
    s.feed(0.002, 150);
    expect(e.sent.length).toBe(1);
    expect(s.result()).toBeNull(); // still listening: the user may go on
    s.feed(0.002, 3000);
    expect(s.result()!.meta.reason).toBe("silence");
    expect(e.sent.length).toBe(1);
    expect(e.drops()).toBe(0);
    expect(await bytes(e.sent[0])).toEqual(await bytes(s.result()!.blob!));
  });

  test("early transcription: speech that goes on drops it, and there is no second one in that recording", async () => {
    const e = early();
    const s = await session({ ...COMPANION, early: e.early });
    s.feed(0.12, 2000);
    s.feed(0.002, 900);
    expect(e.sent.length).toBe(1);
    s.feed(0.12, 1000);
    expect(e.drops()).toBe(1);
    s.feed(0.002, 3000);
    expect(e.sent.length).toBe(1);
    expect(e.drops()).toBe(1);
    expect(s.result()!.blob!.size).toBeGreaterThan(e.sent[0].size);
  });

  test("early transcription: cancelling drops it; without a voice nothing is sent early", async () => {
    const e = early();
    const s = await session({ ...COMPANION, early: e.early });
    s.feed(0.12, 2000);
    s.feed(0.002, 700);
    s.api.cancel();
    expect(e.drops()).toBe(1);
    const quiet = early();
    const q = await session({ ...COMPANION, early: quiet.early });
    q.feed(0.002, 12_000);
    expect(q.result()!.meta.reason).toBe("no_speech");
    expect(quiet.sent.length).toBe(0);
  });

  test("a stalled WebView callback is not silence and cannot cut off the next phrase", async () => {
    const s = await session();
    s.feed(0.12, 2100);
    s.stall(1900);
    s.feed(0.002, 120);
    expect(s.result()).toBeNull();
    s.feed(0.12, 1100);
    const waited = s.feed(0.002, 2600);
    expect(s.result()!.meta.reason).toBe("silence");
    expect(waited).toBeLessThan(1750);
    expect(wavSeconds(s.result()!.blob)).toBeGreaterThan(3.2);
  });

  test("a normal utterance ends about 1.5 s after the last word, not 2.2 s", async () => {
    const s = await session();
    s.feed(0.002, 300); // room
    s.feed(0.12, 3000); // speech
    const waited = s.feed(0.002, 3000);
    const r = s.result()!;
    expect(r).not.toBeNull();
    expect(r.meta.reason).toBe("silence");
    expect(r.meta.heardVoice).toBe(true);
    expect(waited).toBeGreaterThan(1450);
    expect(waited).toBeLessThan(1750);
  });

  test("a very short utterance waits a little longer (1.8 s) in case the sentence continues", async () => {
    const s = await session();
    s.feed(0.12, 600);
    const waited = s.feed(0.002, 3000);
    expect(s.result()!.meta.reason).toBe("silence");
    expect(waited).toBeGreaterThan(1750);
    expect(waited).toBeLessThan(2050);
  });

  test("phrases with 1.0 to 1.4 s pauses between them are sent as ONE utterance (no mid-sentence cut-off)", async () => {
    for (const pause of [1000, 1200, 1400]) {
      const s = await session();
      s.feed(0.12, 700); // a short first phrase: the riskiest moment
      s.feed(0.002, pause);
      expect(s.result()).toBeNull();
      s.feed(0.12, 1800);
      s.feed(0.002, pause);
      expect(s.result()).toBeNull();
      s.feed(0.12, 1500);
      s.feed(0.002, 5000);
      const r = s.result()!;
      expect(r.meta.reason).toBe("silence");
      // the whole sentence is in the upload: 0.7 + 1.0..1.4 + 1.8 + 1.0..1.4 + 1.5 s of audio, silence included
      expect(wavSeconds(r.blob)).toBeGreaterThan(0.7 + 1.8 + 1.5 + 2 * (pause / 1000) - 0.3);
    }
  });

  test("a speaker who pauses mid-sentence gets a longer window, never more than the old 2.2 s", async () => {
    const s = await session();
    s.feed(0.12, 1500);
    s.feed(0.002, 1150); // a 1.15 s pause is NOT the end
    expect(s.result()).toBeNull();
    s.feed(0.12, 1500);
    const waited = s.feed(0.002, 4000);
    expect(s.result()!.meta.reason).toBe("silence");
    expect(waited).toBeGreaterThan(1950); // 1.15 s pause * 1.4 + 0.4 s = 2.0 s
    expect(waited).toBeLessThan(2250);
    // and the old fixed 2.2 s stays the ceiling
    const s2 = await session();
    s2.feed(0.12, 1500);
    s2.feed(0.002, 1400); // 1.4 s pause * 1.4 + 0.4 s = 2.36 s, capped at 2.2 s
    expect(s2.result()).toBeNull();
    s2.feed(0.12, 1500);
    const w2 = s2.feed(0.002, 5000);
    expect(w2).toBeGreaterThan(2100);
    expect(w2).toBeLessThan(2400);
  });

  test("soft speech (0.014) from the very first block is heard and sent, with the old 1.5 s ending", async () => {
    const s = await session();
    s.feed(0.014, 2500); // no quiet lead-in at all
    const waited = s.feed(0.002, 3000);
    const r = s.result()!;
    expect(r.meta.heardVoice).toBe(true);
    expect(r.meta.reason).toBe("silence");
    expect(waited).toBeGreaterThan(1450);
    expect(waited).toBeLessThan(1800);
    expect(wavSeconds(r.blob)).toBeGreaterThan(2.9); // all 2.5 s of speech + the kept tail
  });

  test("steady background noise above 0.016 is handled as before: it counts as voice and the 15 s cap ends the recording", async () => {
    const s = await session();
    s.feed(0.02, 20_000);
    const r = s.result()!;
    expect(r.meta.heardVoice).toBe(true);
    expect(r.meta.reason).toBe("max_length");
  });

  test("room noise just under the old level (0.009) does not stop speech from ending the recording", async () => {
    const s = await session();
    s.feed(0.009, 800);
    s.feed(0.05, 2500);
    const waited = s.feed(0.009, 5000);
    expect(s.result()!.meta.reason).toBe("silence");
    expect(waited).toBeLessThan(1800);
  });

  test("timing is opt-in: a recorder without timing:true never writes to the shared voice timing store", async () => {
    const { voiceTiming } = await import("../src/lib/companion/voice-timing");
    voiceTiming.clear();
    const s = await session({ silenceMs: 2200, maxMs: 15_000, noSpeechMs: 10_000 }); // like pilot / sleep voice command
    s.feed(0.12, 2000);
    s.feed(0.002, 3000);
    expect(s.result()!.meta.heardVoice).toBe(true);
    expect(voiceTiming.turns().length).toBe(0);
    // manual stop too
    const s2 = await session({ silenceMs: 2200 });
    s2.feed(0.12, 2000);
    await s2.api.stop();
    expect(voiceTiming.turns().length).toBe(0);
    // with timing:true the same capture is recorded
    const s3 = await session();
    s3.feed(0.12, 2000);
    s3.feed(0.002, 3000);
    expect(voiceTiming.turns().length).toBe(1);
  });

  test("the 15 s maximum still ends a recording that never goes quiet", async () => {
    const s = await session();
    s.feed(0.12, 20_000);
    expect(s.result()!.meta.reason).toBe("max_length");
  });

  test("silence before the first word and after the last is not uploaded", async () => {
    const s = await session();
    s.feed(0.002, 3000);
    s.feed(0.12, 2000);
    s.feed(0.002, 3000);
    const r = s.result()!;
    // untrimmed would be 3 + 2 + ~1.3 = 6.3 s; kept: 0.5 s lead + 2 s speech + 0.5 s tail
    const sec = wavSeconds(r.blob);
    expect(sec).toBeGreaterThan(2.9);
    expect(sec).toBeLessThan(3.3);
  });

  test("a tap on stop sends what was said, with reason 'manual'", async () => {
    const s = await session();
    s.feed(0.12, 2000);
    s.feed(0.002, 400);
    const blob = await s.api.stop();
    const r = s.result()!;
    expect(blob).not.toBeNull();
    expect(r.meta.reason).toBe("manual");
    expect(r.meta.heardVoice).toBe(true);
  });

  test("timing: speech_end is the last voiced block (not the moment the recorder noticed), then recorder_stopped", async () => {
    const s = await session();
    s.feed(0.12, 2000);
    const lastVoiceAt = s.now();
    s.feed(0.002, 3000);
    const turn = s.voiceTiming.turns()[0];
    expect(turn.kind).toBe("tap");
    expect(turn.endReason).toBe("silence");
    expect(turn.marks.speech_end).toBe(lastVoiceAt);
    const gap = turn.marks.recorder_stopped! - turn.marks.speech_end!;
    expect(gap).toBeGreaterThan(1450);
    expect(gap).toBeLessThan(1800);
  });
});
