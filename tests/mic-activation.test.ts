// First-tap microphone activation (iPhone Safari / WKWebView), hands-free interruption and the
// microphone debug numbers. Real useMicRecorder + HandsFreeLoop code against a fake `react`, a
// fake getUserMedia and a fake AudioContext that logs the ORDER of calls. Not a phone test: what
// only a device can show (that iOS honours the gesture) is listed in the PR description.
//
//   bun test tests/mic-activation.test.ts
import { beforeAll, beforeEach, describe, expect, mock, test } from "bun:test";
import * as loopMod from "../src/lib/companion/hands-free-loop";

const { HandsFreeLoop, openCapture, HANDS_FREE_SETTLE_MS, HANDS_FREE_MAX_TAP_WAIT_MS } = loopMod;

// ── minimal hooks (same approach as tests/mic-recorder.test.ts) ───────────────
type Slot = { v: unknown };
let slots: Slot[] = [];
let idx = 0;
mock.module("react", () => ({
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
}));

// ── fakes ─────────────────────────────────────────────────────────────────────
const log: string[] = [];
class FakeTrack {
  enabled = true;
  muted = false;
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
let gumInstant = true;
let gumCalls = 0;
/** What the nth resume() (1-based) does: ok | stay | reject | hang. */
let resumePlan: (n: number) => "ok" | "stay" | "reject" | "hang" = () => "ok";
let ctxCount = 0;
let closeCalls = 0;
let initialState = "suspended";
let autoFrame = true;
let lastCtx: FakeCtx | null = null;
const silent = () => ({ inputBuffer: { getChannelData: () => new Float32Array(4096) } });
const loud = (level: number) => ({
  inputBuffer: { getChannelData: () => new Float32Array(4096).fill(level) },
});
class FakeProc {
  onaudioprocess: ((e: unknown) => void) | null = null;
  connect() {
    log.push("proc:connect");
    if (autoFrame) setTimeout(() => this.onaudioprocess?.(silent()), 0);
  }
  disconnect() {}
}
let procs: FakeProc[] = [];
class FakeCtx {
  sampleRate = 48000;
  destination = {};
  state = initialState;
  resumeCalls = 0;
  constructor() {
    ctxCount++;
    lastCtx = this;
    log.push("ctx:new");
  }
  resume() {
    const n = ++this.resumeCalls;
    log.push(`ctx:resume#${n}`);
    const how = resumePlan(n);
    if (how === "hang") return new Promise<void>(() => {});
    if (how === "reject") return Promise.reject(new DOMException("not allowed", "NotAllowedError"));
    if (how === "ok") this.state = "running";
    return Promise.resolve();
  }
  close() {
    closeCalls++;
    this.state = "closed";
  }
  createMediaStreamSource() {
    return { connect() {}, disconnect() {} };
  }
  createScriptProcessor() {
    const p = new FakeProc();
    procs.push(p);
    return p;
  }
}

type Rec = typeof import("../src/lib/voice/useMicRecorder");
let mod: Rec;
let shared: typeof import("../src/lib/voice/shared-audio-context");
let diagMod: typeof import("../src/lib/voice/mic-diagnostics");
beforeAll(async () => {
  (globalThis as Record<string, unknown>).window = { AudioContext: FakeCtx };
  const nav: Record<string, unknown> = {
    mediaDevices: {
      getUserMedia: () => {
        gumCalls++;
        log.push("gum:call");
        return new Promise<FakeStream>((res, rej) => {
          const s = new FakeStream();
          streams.push(s);
          if (gumInstant) {
            log.push("gum:resolve");
            res(s);
          } else {
            gumResolvers.push(() => {
              log.push("gum:resolve");
              res(s);
            });
            gumRejecters.push(rej);
          }
        });
      },
    },
  };
  Object.defineProperty(nav, "userAgent", { get: () => "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) Safari" });
  (globalThis as Record<string, unknown>).navigator = nav;
  mod = await import("../src/lib/voice/useMicRecorder");
  shared = await import("../src/lib/voice/shared-audio-context");
  diagMod = await import("../src/lib/voice/mic-diagnostics");
});

function mic(opts: Record<string, unknown> = {}) {
  slots = [];
  idx = 0;
  const call = () => {
    idx = 0;
    return mod.useMicRecorder(opts);
  };
  const api = call();
  return { api, render: call };
}
const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));

beforeEach(() => {
  log.length = 0;
  streams = [];
  gumResolvers = [];
  gumRejecters = [];
  gumInstant = true;
  gumCalls = 0;
  resumePlan = () => "ok";
  ctxCount = 0;
  closeCalls = 0;
  initialState = "suspended";
  autoFrame = true;
  procs = [];
  lastCtx = null;
  shared.resetSharedAudioContextForTests();
  diagMod.micDiag.setEnabled(false);
});

// ── (1) the context is created and resumed inside the tap, before getUserMedia resolves ──────
describe("first tap: AudioContext unlocked inside the gesture", () => {
  test("start() creates AND resumes the context, and calls getUserMedia, all synchronously (before any await)", () => {
    gumInstant = false; // the permission prompt is open: getUserMedia has not resolved
    const { api } = mic();
    void api.start(() => {}); // NOT awaited: only the synchronous part has run
    expect(log).toEqual(["ctx:new", "ctx:resume#1", "gum:call"]);
    expect(api.getState()).toBe("requesting");
  });

  test("the recorder's context is created before the permission prompt resolves (not after it, outside the tap)", async () => {
    gumInstant = false;
    const { api } = mic();
    const p = api.start(() => {});
    await tick(5);
    expect(log.indexOf("ctx:new")).toBeLessThan(log.indexOf("gum:call"));
    expect(log).not.toContain("gum:resolve");
    expect(ctxCount).toBe(1);
    gumResolvers.shift()!();
    await p;
    expect(api.getState()).toBe("listening");
    expect(ctxCount).toBe(1); // still the one created in the tap
  });

  test("recorder and playback share ONE context: the shared one is reused, and release() does not close it", async () => {
    const playbackCtx = shared.getSharedAudioContext(); // what prepareVoicePlayback() obtains in speak.ts
    expect(playbackCtx).not.toBeNull();
    const { api } = mic();
    await api.start(() => {});
    expect(ctxCount).toBe(1);
    expect(shared.peekSharedAudioContext()).toBe(playbackCtx);
    api.cancel();
    api.release();
    expect(closeCalls).toBe(0); // playback still needs it
    expect(playbackCtx!.state).toBe("running");
    await api.start(() => {});
    expect(ctxCount).toBe(1);
  });

  test("a closed shared context is replaced instead of reused", () => {
    const a = shared.getSharedAudioContext()!;
    a.close();
    const b = shared.getSharedAudioContext()!;
    expect(b).not.toBe(a);
    expect(ctxCount).toBe(2);
  });

  test("an already running context is not resumed again (no extra work on later turns)", async () => {
    const { api } = mic();
    await api.start(() => {});
    api.cancel();
    log.length = 0;
    await api.start(() => {});
    expect(log.filter((l) => l.startsWith("ctx:resume"))).toEqual([]);
    expect(api.getState()).toBe("listening");
  });
});

// ── (2) resume retry, honest messages, "listening" only when frames arrive ───────────────────
describe("resume retry and 'listening' only when sound flows", () => {
  test("the permission prompt suspends the context: resume is retried ONCE after the stream is granted", async () => {
    gumInstant = false;
    resumePlan = (n) => (n === 1 ? "stay" : "ok"); // the tap-time resume does not take; the retry does
    const { api } = mic();
    const p = api.start(() => {});
    gumResolvers.shift()!();
    await p;
    expect(log.filter((l) => l.startsWith("ctx:resume"))).toEqual(["ctx:resume#1", "ctx:resume#2"]);
    expect(api.getState()).toBe("listening");
    expect(api.getFailure()).toBeNull();
  });

  test("a context that was running at the tap but got suspended by the prompt is resumed after the grant", async () => {
    initialState = "running";
    gumInstant = false;
    const { api } = mic();
    const p = api.start(() => {});
    expect(log).toEqual(["ctx:new", "gum:call"]); // nothing to resume yet
    lastCtx!.state = "suspended"; // the iOS prompt interrupted the session
    gumResolvers.shift()!();
    await p;
    expect(log.filter((l) => l.startsWith("ctx:resume"))).toEqual(["ctx:resume#1"]);
    expect(api.getState()).toBe("listening");
  });

  test("never more than two resumes: still not running after the retry is a specific error, not 'listening'", async () => {
    resumePlan = () => "stay";
    const { api, render } = mic();
    await api.start(() => {});
    expect(log.filter((l) => l.startsWith("ctx:resume")).length).toBe(2);
    expect(api.getState()).toBe("error");
    expect(api.getFailure()).toBe("context_not_running");
    expect(render().error).toBe(mod.MIC_AUDIO_PAUSED_MESSAGE);
    expect(mod.MIC_AUDIO_PAUSED_MESSAGE).not.toMatch(/audio_context|NotAllowed/);
    expect(procs.length).toBe(0); // no graph was built
  });

  test("a resume() that rejects is not swallowed silently: it is recorded for the debug panel and start() fails honestly", async () => {
    diagMod.micDiag.setEnabled(true);
    resumePlan = () => "reject";
    const { api } = mic();
    await api.start(() => {});
    expect(api.getState()).toBe("error");
    const d = diagMod.micDiag.get();
    expect(d.resumeError).toContain("NotAllowedError");
    expect(d.ctxBefore).toBe("suspended");
    expect(d.ctxAfter).toBe("suspended");
    expect(d.failure).toBe("context_not_running");
  });

  test("'listening' is claimed only when the first audio frame arrives", async () => {
    autoFrame = false;
    const { api } = mic();
    const p = api.start(() => {});
    await tick(20);
    expect(procs.length).toBe(1); // graph connected...
    expect(api.getState()).toBe("requesting"); // ...but NOT listening: no samples yet
    procs[0].onaudioprocess!(loud(0.05));
    await p;
    expect(api.getState()).toBe("listening");
  });

  test("stop() while the start is still waiting for its first frame aborts the start: it never begins recording or calls the stop callback", async () => {
    autoFrame = false;
    const { api } = mic();
    let called = 0;
    const p = api.start(() => { called += 1; });
    await tick(20);
    expect(api.getState()).toBe("requesting");
    const blob = await api.stop(); // user taps stop before any sound arrived
    expect(blob).toBeNull();
    await p;
    expect(api.getState()).toBe("idle");
    // A late frame from the dead graph must not revive the recording.
    if (procs[0]?.onaudioprocess) procs[0].onaudioprocess(loud(0.05));
    await tick(20);
    expect(api.getState()).toBe("idle");
    expect(called).toBe(0);
  });

  test("no frame within the timeout: explicit error, the stream is dropped so the next tap asks afresh", async () => {
    autoFrame = false;
    const { api, render } = mic();
    const t0 = Date.now();
    await api.start(() => {});
    expect(Date.now() - t0).toBeGreaterThanOrEqual(mod.FIRST_FRAME_TIMEOUT_MS - 50);
    expect(api.getState()).toBe("error");
    expect(api.getFailure()).toBe("no_frames");
    expect(render().error).toBe(mod.MIC_NO_AUDIO_MESSAGE);
    expect(streams[0].tracks[0].readyState).toBe("ended"); // dead track is not reused
    autoFrame = true;
    await api.start(() => {});
    expect(gumCalls).toBe(2);
    expect(api.getState()).toBe("listening");
    expect(api.getFailure()).toBeNull();
  }, 10_000);

  test("cancel() while waiting for the first frame ends the wait at once and reports no error", async () => {
    autoFrame = false;
    const { api } = mic();
    const p = api.start(() => {});
    await tick(5);
    api.cancel();
    const t0 = Date.now();
    await p;
    expect(Date.now() - t0).toBeLessThan(500);
    expect(api.getState()).toBe("idle");
    expect(api.getFailure()).toBeNull();
  });
});

// ── (4) hands-free: an interrupted context is "tap to continue", not a silent stop ───────────
describe("hands-free interruption", () => {
  function harness(listenResult: () => Promise<boolean | "needs_tap">) {
    let t = 0;
    const timers: Array<{ at: number; fn: () => void; id: number; dead?: boolean }> = [];
    let next = 1;
    const events: string[] = [];
    const loop = new HandsFreeLoop({
      timers: {
        set: (fn: () => void, ms: number) => {
          const h = { at: t + ms, fn, id: next++ };
          timers.push(h);
          return h;
        },
        clear: (h: unknown) => void ((h as { dead?: boolean }).dead = true),
      },
      now: () => t,
      gate: () => ({ kind: "ok" }),
      listen: listenResult,
      onNeedsTap: () => events.push("needs_tap"),
      onStop: (r: string) => events.push(`stop:${r}`),
    });
    const advance = async (ms: number) => {
      const end = t + ms;
      for (;;) {
        const due = timers.filter((x) => !x.dead && x.at <= end).sort((a, b) => a.at - b.at)[0];
        if (!due) break;
        t = due.at;
        due.dead = true;
        due.fn();
        await Promise.resolve();
        await Promise.resolve();
      }
      t = end;
    };
    return { loop, events, advance };
  }

  /** A loop that finished a turn and is about to reopen the mic programmatically. */
  async function atReopen(h: ReturnType<typeof harness>) {
    h.loop.start();
    h.loop.markListening();
    h.loop.captureClosed();
    h.loop.captureEnded("speech");
    h.loop.replyDone(false);
    await h.advance(HANDS_FREE_SETTLE_MS + 1);
  }

  test("openCapture reports 'needs_tap' when the phone paused page audio, and false for other failures", async () => {
    const loop = { active: true };
    const mk = (failure: string | null) => ({
      start: async () => {},
      cancel: () => {},
      getState: () => "error",
      getFailure: () => failure,
    });
    expect(await openCapture(loop, mk("context_not_running"), () => {})).toBe("needs_tap");
    expect(await openCapture(loop, mk("no_frames"), () => {})).toBe("needs_tap");
    expect(await openCapture(loop, mk("permission"), () => {})).toBe(false);
    expect(await openCapture(loop, mk("other"), () => {})).toBe(false);
    expect(await openCapture(loop, { ...mk(null), getFailure: undefined }, () => {})).toBe(false);
  });

  test("an interrupted reopen waits for ONE tap instead of stopping; the tap continues the same session", async () => {
    let calls = 0;
    const h = harness(async () => (++calls === 1 ? "needs_tap" : true));
    await atReopen(h);
    expect(h.loop.active).toBe(true);
    expect(h.loop.phase).toBe("needs_tap");
    expect(h.loop.needsTap).toBe(true);
    expect(h.events).toEqual(["needs_tap"]); // surfaced to the page, no stop
    expect(h.loop.turns).toBe(1);

    expect(h.loop.resumeFromTap()).toBe(true); // the tap (the page opens the mic inside it)
    expect(h.loop.phase).toBe("listening");
    expect(h.loop.needsTap).toBe(false);
    expect(h.loop.turns).toBe(1); // same session
    expect(h.loop.resumeFromTap()).toBe(false); // not waiting any more
    // and the loop carries on normally afterwards
    h.loop.markListening();
    h.loop.captureClosed();
    h.loop.captureEnded("speech");
    expect(h.loop.turns).toBe(2);
    expect(h.events).toEqual(["needs_tap"]);
  });

  test("nobody taps: the loop ends after the bounded wait with the 'interrupted' reason and message", async () => {
    const h = harness(async () => "needs_tap");
    await atReopen(h);
    expect(h.loop.phase).toBe("needs_tap");
    await h.advance(HANDS_FREE_MAX_TAP_WAIT_MS + 1);
    expect(h.loop.active).toBe(false);
    expect(h.loop.lastStopReason).toBe("interrupted");
    expect(h.events).toEqual(["needs_tap", "stop:interrupted"]);
    expect(loopMod.stopMessage("interrupted")).toMatch(/Tap the mic to continue/);
  });

  test("a genuine failure (not an audio interruption) still stops with 'error', as before", async () => {
    const h = harness(async () => false);
    await atReopen(h);
    expect(h.loop.active).toBe(false);
    expect(h.loop.lastStopReason).toBe("error");
    expect(h.events).toEqual(["stop:error"]);
  });

  test("the user can stop while it waits for the tap", async () => {
    const h = harness(async () => "needs_tap");
    await atReopen(h);
    h.loop.stop("user");
    expect(h.loop.active).toBe(false);
    expect(h.events).toEqual(["needs_tap", "stop:user"]);
  });

  test("end to end with the real recorder: an interrupted context on the programmatic reopen yields 'needs_tap'", async () => {
    const { api } = mic();
    await api.start(() => {});
    api.cancel(); // first turn done; the context is running and shared
    lastCtx!.state = "interrupted"; // a call / Siri interrupted page audio
    resumePlan = () => "stay"; // resume() without a gesture does not work
    const out = await openCapture({ active: true }, api, () => {});
    expect(out).toBe("needs_tap");
    // the user's tap is a gesture: resume now works and the mic opens
    resumePlan = () => "ok";
    await api.start(() => {});
    expect(api.getState()).toBe("listening");
  });
});

// ── (5) debug numbers: only when the panel is on, no PII ─────────────────────────────────────
describe("microphone debug numbers (?voiceDebug=1)", () => {
  test("nothing is collected while the panel is off", async () => {
    const { api } = mic();
    await api.start(() => {});
    procs[0].onaudioprocess!(loud(0.1));
    await api.stop();
    const d = diagMod.micDiag.get();
    expect(d).toEqual(diagMod.EMPTY_DIAGNOSTICS);
    diagMod.micDiag.update({ sttStatus: 200 });
    expect(diagMod.micDiag.get().sttStatus).toBeNull();
  });

  test("a good capture records context states, track state, frames, RMS/peak, first-frame time and blob bytes", async () => {
    diagMod.micDiag.setEnabled(true);
    const { api } = mic();
    await api.start(() => {});
    for (let i = 0; i < 30; i++) procs[0].onaudioprocess!(loud(i === 10 ? 0.2 : 0.05));
    await api.stop();
    diagMod.micDiag.update({ sttStatus: 200 });
    const d = diagMod.micDiag.get();
    expect(d.ctxBefore).toBe("suspended");
    expect(d.ctxAfter).toBe("running");
    expect(d.resumeRetried).toBe(false);
    expect(d.trackReadyState).toBe("live");
    expect(d.trackMuted).toBe(false);
    expect(d.trackEnabled).toBe(true);
    expect(d.frames).toBe(31); // the first (silent) frame + 30
    expect(d.rms).toBeCloseTo(0.05, 3);
    expect(d.peak).toBeCloseTo(0.2, 3);
    expect(d.firstFrameMs).not.toBeNull();
    expect(d.blobBytes).toBeGreaterThan(2048);
    expect(d.sttStatus).toBe(200);
    expect(d.gumError).toBeNull();
    expect(d.failure).toBeNull();
  });

  test("a getUserMedia failure records the error NAME only", async () => {
    diagMod.micDiag.setEnabled(true);
    gumInstant = false;
    const { api } = mic();
    const p = api.start(() => {});
    gumRejecters.shift()!(new DOMException("User denied microphone for https://example.com/secret", "NotAllowedError"));
    await p;
    const d = diagMod.micDiag.get();
    expect(d.gumError).toBe("NotAllowedError");
    expect(d.failure).toBe("permission");
    expect(JSON.stringify(d)).not.toMatch(/example\.com|secret/);
  });

  test("a muted / dead track and the missing frames are visible", async () => {
    diagMod.micDiag.setEnabled(true);
    autoFrame = false;
    gumInstant = false;
    const { api } = mic();
    const p = api.start(() => {});
    gumResolvers.shift()!();
    await tick(5);
    streams[0].tracks[0].muted = true;
    await p;
    const d = diagMod.micDiag.get();
    expect(d.failure).toBe("no_frames");
    expect(d.frames).toBe(0);
    expect(d.trackMuted).toBe(true); // sampled when the wait gave up
  }, 10_000);

  test("describeError keeps a name and a short message, never long text", () => {
    expect(diagMod.describeError(new DOMException("x".repeat(500), "InvalidStateError")).length).toBeLessThan(120);
    expect(diagMod.describeError(undefined)).toBe("Error");
  });

  test("turning the panel off forgets every number", () => {
    diagMod.micDiag.setEnabled(true);
    diagMod.micDiag.update({ blobBytes: 1234, sttStatus: 500, gumError: "NotFoundError" });
    diagMod.micDiag.setEnabled(false);
    expect(diagMod.micDiag.get()).toEqual(diagMod.EMPTY_DIAGNOSTICS);
  });
});
