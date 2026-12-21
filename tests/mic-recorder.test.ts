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
class FakeProc {
  onaudioprocess: ((e: unknown) => void) | null = null;
  connect() {}
  disconnect() {}
}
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
    return new FakeProc();
  }
}

let useMicRecorder: typeof import("../src/lib/voice/useMicRecorder").useMicRecorder;
let RESUME_TIMEOUT_MS: number;
let MIC_START_FAILED_MESSAGE: string;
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
});

function mic() {
  slots = [];
  idx = 0;
  const call = () => {
    idx = 0;
    return useMicRecorder({}) as ReturnType<typeof import("../src/lib/voice/useMicRecorder").useMicRecorder>;
  };
  const first = call();
  // hooks are stable closures over refs; state getters via the latest render
  return { api: first, render: call };
}
const tick = () => new Promise((r) => setTimeout(r, 0));

beforeEach(() => {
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

  test("a context that stays suspended fails start() with the friendly message", async () => {
    resumeBehaviour = "stay";
    ctxState = "suspended";
    const { api, render } = mic();
    await api.start(() => {});
    expect(api.getState()).toBe("error");
    expect(render().error).toBe(MIC_START_FAILED_MESSAGE);
    expect(MIC_START_FAILED_MESSAGE).toBe("Couldn't start the microphone. Tap to try again.");
  });
});
