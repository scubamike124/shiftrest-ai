// Hands-free loop rules (src/lib/companion/hands-free-loop.ts): a fake clock and a
// fake recorder stand in for the page. This proves the rules only; it is not a
// phone test.
//
//   bun test tests/hands-free-loop.test.ts
import { describe, expect, test } from "bun:test";
import {
  HANDS_FREE_MAX_GATE_WAIT_MS,
  HANDS_FREE_MAX_LISTEN_MS,
  HANDS_FREE_MAX_REPLY_WAIT_MS,
  HANDS_FREE_MAX_TURNS,
  HANDS_FREE_SETTLE_MS,
  HandsFreeLoop,
  classifyCapture,
  evaluateGate,
  onSpeechStartedWhileOpen,
  openCapture,
  stopAndDiscard,
  stopMessage,
  type RecorderLike,
  type GateSnapshot,
  type HandsFreeStopReason,
} from "../src/lib/companion/hands-free-loop";

const OK: GateSnapshot = {
  visible: true,
  consentGranted: true,
  crisisCard: false,
  repliesAudible: true,
  speaking: false,
  sending: false,
  transcribing: false,
  micBusy: false,
};

function rig(initial: Partial<GateSnapshot> = {}, listenResult = true, native = false) {
  let t = 0;
  let nextId = 1;
  const pending = new Map<number, { at: number; fn: () => void }>();
  const snap: GateSnapshot = { ...OK, ...initial };
  const log = { listens: 0, stops: [] as HandsFreeStopReason[], listenWhileSpeaking: 0 };
  let listenImpl: () => Promise<boolean> = async () => listenResult;
  const loop = new HandsFreeLoop({
    timers: {
      set: (fn, ms) => {
        const id = nextId++;
        pending.set(id, { at: t + ms, fn });
        return id;
      },
      clear: (h) => void pending.delete(h as number),
    },
    now: () => t,
    gate: () => evaluateGate(snap),
    nativeListening: () => native,
    listen: () => {
      log.listens++;
      if (snap.speaking) log.listenWhileSpeaking++;
      return listenImpl();
    },
    onStop: (r) => log.stops.push(r),
  });
  const advance = async (ms: number) => {
    const end = t + ms;
    for (;;) {
      let next: [number, { at: number; fn: () => void }] | null = null;
      for (const e of pending) if (e[1].at <= end && (!next || e[1].at < next[1].at)) next = e;
      if (!next) break;
      t = Math.max(t, next[1].at);
      pending.delete(next[0]);
      next[1].fn();
      await Promise.resolve();
      await Promise.resolve();
    }
    t = end;
  };
  return { loop, snap, log, advance, pending, setListen: (f: () => Promise<boolean>) => (listenImpl = f) };
}

describe("evaluateGate", () => {
  test("ok when nothing is happening", () => expect(evaluateGate(OK)).toEqual({ kind: "ok" }));
  test("hard stops", () => {
    expect(evaluateGate({ ...OK, visible: false })).toEqual({ kind: "stop", reason: "hidden" });
    expect(evaluateGate({ ...OK, consentGranted: false })).toEqual({ kind: "stop", reason: "consent" });
    expect(evaluateGate({ ...OK, crisisCard: true })).toEqual({ kind: "stop", reason: "crisis" });
    expect(evaluateGate({ ...OK, repliesAudible: false })).toEqual({ kind: "stop", reason: "muted" });
  });
  test("crisis wins over a busy assistant (never waits, never listens)", () => {
    expect(evaluateGate({ ...OK, crisisCard: true, speaking: true })).toEqual({ kind: "stop", reason: "crisis" });
  });
  test("waits while speaking, streaming, transcribing or recording", () => {
    for (const k of ["speaking", "sending", "transcribing", "micBusy"] as const) {
      expect(evaluateGate({ ...OK, [k]: true })).toEqual({ kind: "wait" });
    }
  });
});

describe("classifyCapture / stopMessage", () => {
  test("no voice or an empty transcript is silence", () => {
    expect(classifyCapture(false, "hello")).toBe("silence");
    expect(classifyCapture(true, "   ")).toBe("silence");
    expect(classifyCapture(true, null)).toBe("silence");
    expect(classifyCapture(true, "hi")).toBe("speech");
  });
  test("silent stops say nothing; automatic stops explain themselves", () => {
    expect(stopMessage("user")).toBeNull();
    expect(stopMessage("unmount")).toBeNull();
    for (const r of ["no_speech", "error", "crisis", "muted", "max_turns", "stalled"] as const) {
      expect(stopMessage(r)).toBeTruthy();
    }
  });
});

describe("HandsFreeLoop", () => {
  test("reopens the mic after the reply has been spoken, never before", async () => {
    const r = rig({ speaking: true });
    r.loop.start();
    r.loop.captureEnded("speech");
    r.loop.replyDone(true);
    await r.advance(HANDS_FREE_SETTLE_MS * 3);
    expect(r.log.listens).toBe(0); // still waiting for the audio
    r.snap.speaking = false;
    r.loop.speechFinished();
    await r.advance(HANDS_FREE_SETTLE_MS - 1);
    expect(r.log.listens).toBe(0); // settle delay: the speaker tail is gone first
    await r.advance(1);
    expect(r.log.listens).toBe(1);
    expect(r.log.listenWhileSpeaking).toBe(0);
    expect(r.loop.phase).toBe("listening");
  });

  test("a reply without audio reopens after the settle delay", async () => {
    const r = rig();
    r.loop.start();
    r.loop.captureEnded("speech");
    r.loop.replyDone(false);
    await r.advance(HANDS_FREE_SETTLE_MS);
    expect(r.log.listens).toBe(1);
  });

  test("never listens while audio is playing even if the page signals early", async () => {
    const r = rig({ speaking: true });
    r.loop.start();
    r.loop.captureEnded("speech");
    r.loop.replyDone(false); // page thinks it is done, but the gate still sees audio
    await r.advance(5_000);
    expect(r.log.listens).toBe(0);
    r.snap.speaking = false;
    await r.advance(300);
    expect(r.log.listens).toBe(1);
    expect(r.log.listenWhileSpeaking).toBe(0);
  });

  test("stops after two consecutive no-speech captures; speech resets the count", async () => {
    const r = rig();
    r.loop.start();
    r.loop.captureEnded("silence");
    await r.advance(HANDS_FREE_SETTLE_MS);
    expect(r.log.listens).toBe(1);
    r.loop.captureEnded("speech"); // resets the streak
    r.loop.replyDone(false);
    await r.advance(HANDS_FREE_SETTLE_MS);
    r.loop.captureEnded("silence");
    await r.advance(HANDS_FREE_SETTLE_MS);
    expect(r.log.stops).toEqual([]);
    r.loop.captureEnded("silence");
    expect(r.log.stops).toEqual(["no_speech"]);
    await r.advance(10_000);
    expect(r.log.listens).toBe(3);
  });

  test("a capture error stops the loop", () => {
    const r = rig();
    r.loop.start();
    r.loop.captureEnded("error");
    expect(r.log.stops).toEqual(["error"]);
  });

  test("a failed reply stops the loop", () => {
    const r = rig();
    r.loop.start();
    r.loop.captureEnded("speech");
    r.loop.replyDone(false, false);
    expect(r.log.stops).toEqual(["error"]);
  });

  test("listen() failing or throwing stops the loop", async () => {
    const a = rig({}, false);
    a.loop.start();
    a.loop.captureEnded("silence");
    await a.advance(HANDS_FREE_SETTLE_MS);
    expect(a.log.stops).toEqual(["error"]);

    const b = rig();
    b.setListen(() => Promise.reject(new Error("denied")));
    b.loop.start();
    b.loop.captureEnded("silence");
    await b.advance(HANDS_FREE_SETTLE_MS);
    expect(b.log.stops).toEqual(["error"]);
  });

  test("hard gate stops at reopen time: hidden, consent, crisis, muted", async () => {
    for (const [patch, reason] of [
      [{ visible: false }, "hidden"],
      [{ consentGranted: false }, "consent"],
      [{ crisisCard: true }, "crisis"],
      [{ repliesAudible: false }, "muted"],
    ] as const) {
      const r = rig(patch);
      r.loop.start();
      r.loop.captureEnded("speech");
      r.loop.replyDone(false);
      await r.advance(HANDS_FREE_SETTLE_MS);
      expect(r.log.stops).toEqual([reason]);
      expect(r.log.listens).toBe(0);
    }
  });

  test("the user can stop at any time; nothing reopens afterwards", async () => {
    const r = rig();
    r.loop.start();
    r.loop.captureEnded("speech");
    r.loop.replyDone(false);
    r.loop.stop("user");
    await r.advance(60_000);
    expect(r.log.listens).toBe(0);
    expect(r.log.stops).toEqual(["user"]);
    r.loop.stop("user"); // idempotent
    expect(r.log.stops).toEqual(["user"]);
    expect(r.loop.active).toBe(false);
  });

  test("unmount cancels the pending reopen", async () => {
    const r = rig();
    r.loop.start();
    r.loop.captureEnded("silence");
    r.loop.stop("unmount");
    await r.advance(60_000);
    expect(r.log.listens).toBe(0);
    expect(r.pending.size).toBe(0);
  });

  test(`is bounded: stops after ${HANDS_FREE_MAX_TURNS} turns, after the last reply was heard`, async () => {
    const r = rig();
    r.loop.start();
    for (let i = 1; i <= HANDS_FREE_MAX_TURNS; i++) {
      r.loop.captureEnded("speech");
      r.loop.replyDone(true);
      r.loop.speechFinished();
      if (i < HANDS_FREE_MAX_TURNS) {
        expect(r.loop.active).toBe(true);
        await r.advance(HANDS_FREE_SETTLE_MS);
      }
    }
    expect(r.log.stops).toEqual(["max_turns"]);
    expect(r.log.listens).toBe(HANDS_FREE_MAX_TURNS - 1);
    await r.advance(60_000);
    expect(r.log.listens).toBe(HANDS_FREE_MAX_TURNS - 1);
  });

  test("a new session after max_turns starts fresh", async () => {
    const r = rig();
    r.loop.start();
    for (let i = 0; i < HANDS_FREE_MAX_TURNS; i++) {
      r.loop.captureEnded("speech");
      r.loop.replyDone(false);
      await r.advance(HANDS_FREE_SETTLE_MS);
    }
    expect(r.loop.lastStopReason).toBe("max_turns");
    r.loop.start();
    expect(r.loop.turns).toBe(0);
    expect(r.loop.active).toBe(true);
  });

  test("gives up if the audio never finishes or the gate never clears", async () => {
    const a = rig();
    a.loop.start();
    a.loop.captureEnded("speech");
    a.loop.replyDone(true);
    await a.advance(HANDS_FREE_MAX_REPLY_WAIT_MS + 1);
    expect(a.log.stops).toEqual(["stalled"]);

    const b = rig({ speaking: true });
    b.loop.start();
    b.loop.captureEnded("silence");
    await b.advance(HANDS_FREE_MAX_GATE_WAIT_MS + HANDS_FREE_SETTLE_MS + 500);
    expect(b.log.stops).toEqual(["stalled"]);
    expect(b.log.listens).toBe(0);
  });

  test("late or stray events are ignored", async () => {
    const r = rig();
    r.loop.captureEnded("speech"); // not started
    r.loop.speechFinished();
    r.loop.replyDone(false);
    expect(r.loop.active).toBe(false);
    r.loop.start();
    r.loop.speechFinished(); // not waiting for audio
    r.loop.replyDone(false); // not waiting for a reply
    await r.advance(10_000);
    expect(r.log.listens).toBe(0);
    expect(r.loop.phase).toBe("listening");
  });
});

// A recorder with the same open/cancel semantics as useMicRecorder: start() is async
// ("requesting"), cancel() during that window aborts it (generation token).
function fakeRecorder(openMs = 0) {
  let state = "idle";
  let gen = 0;
  const rec = {
    opened: 0,
    cancels: 0,
    onStop: null as null | ((b: Blob | null, m: { heardVoice: boolean }) => void),
    openDelay: openMs,
    state: () => state,
    release: null as null | (() => void),
  };
  const api: RecorderLike = {
    async start(onStop) {
      if (state !== "idle") return;
      state = "requesting";
      const mine = ++gen;
      await new Promise<void>((res) => (rec.release = res));
      if (mine !== gen) return; // cancelled while opening
      rec.opened++;
      rec.onStop = onStop;
      state = "listening";
    },
    cancel() {
      if (state !== "listening" && state !== "requesting") return;
      rec.cancels++;
      gen++;
      rec.onStop = null;
      state = "idle";
    },
    getState: () => state,
  };
  return { api, rec };
}

describe("listen watchdog and stale results", () => {
  test("active native dictation outlives the web limit but stays bounded", async () => {
    const r = rig({}, true, true);
    r.loop.start();
    r.loop.markListening();
    await r.advance(59_999);
    expect(r.log.stops).toEqual([]);
    await r.advance(1);
    expect(r.log.stops).toEqual(["error"]);
  });
  test("a capture that never ends (dead audio graph) stops the loop with an error", async () => {
    const r = rig();
    r.loop.start();
    r.loop.markListening();
    await r.advance(HANDS_FREE_MAX_LISTEN_MS - 1);
    expect(r.log.stops).toEqual([]);
    await r.advance(1);
    expect(r.log.stops).toEqual(["error"]);
  });

  test("the watchdog is also armed after a programmatic reopen, and cleared when the capture ends", async () => {
    const r = rig();
    r.loop.start();
    r.loop.captureEnded("silence");
    await r.advance(HANDS_FREE_SETTLE_MS);
    expect(r.log.listens).toBe(1);
    await r.advance(HANDS_FREE_MAX_LISTEN_MS - 100);
    r.loop.captureEnded("speech"); // ended in time
    r.loop.replyDone(true);
    await r.advance(HANDS_FREE_MAX_LISTEN_MS);
    expect(r.log.stops).toEqual([]);
  });

  test("a late listen() result from an earlier session cannot stop a restarted one", async () => {
    const r = rig();
    let resolveOld!: (ok: boolean) => void;
    r.setListen(() => new Promise<boolean>((res) => (resolveOld = res)));
    r.loop.start();
    r.loop.captureEnded("silence");
    await r.advance(HANDS_FREE_SETTLE_MS); // listen() pending
    r.loop.stop("user");
    r.loop.start(); // new session
    resolveOld(false);
    await Promise.resolve();
    await Promise.resolve();
    expect(r.log.stops).toEqual(["user"]);
    expect(r.loop.active).toBe(true);
  });

  test("captureInterrupted goes back to waiting without counting silence", async () => {
    const r = rig();
    r.loop.start();
    r.loop.captureInterrupted();
    expect(r.loop.silentStreak).toBe(0);
    await r.advance(HANDS_FREE_SETTLE_MS);
    expect(r.log.listens).toBe(1);
  });
});

describe("recorder glue (fake recorder)", () => {
  test("item 1: loop stopped while the mic is still opening -> mic is closed, nothing is sent", async () => {
    const { api, rec } = fakeRecorder();
    const loop = { active: true };
    const sent: unknown[] = [];
    const p = openCapture(loop, api, (b) => sent.push(b));
    expect(api.getState()).toBe("requesting");
    loop.active = false; // the loop was stopped (e.g. hidden) during start()
    rec.release!();
    expect(await p).toBe(false);
    expect(api.getState()).toBe("idle");
    expect(rec.onStop).toBeNull();
    expect(sent).toEqual([]);
  });

  test("item 1: cancel() during 'requesting' aborts the start itself", async () => {
    const { api, rec } = fakeRecorder();
    const p = api.start(() => {});
    api.cancel();
    rec.release!();
    await p;
    expect(api.getState()).toBe("idle");
    expect(rec.opened).toBe(0);
  });

  test("openCapture on a live loop reports listening", async () => {
    const { api, rec } = fakeRecorder();
    const p = openCapture({ active: true }, api, () => {});
    rec.release!();
    expect(await p).toBe(true);
  });

  test("item 3: other speech starting while the mic is open discards the capture and re-waits", async () => {
    const r = rig();
    const { api, rec } = fakeRecorder();
    r.loop.start();
    const p = api.start(() => {});
    rec.release!();
    await p;
    expect(api.getState()).toBe("listening");
    expect(onSpeechStartedWhileOpen(r.loop, api)).toBe(true);
    expect(api.getState()).toBe("idle");
    expect(r.loop.active).toBe(true);
    await r.advance(HANDS_FREE_SETTLE_MS);
    expect(r.log.listens).toBe(1); // reopened after the quiet moment, not counted as silence
    expect(r.loop.silentStreak).toBe(0);
  });

  test("item 3: in tap mode (no loop) the capture is cancelled too; an idle mic is left alone", async () => {
    const { api, rec } = fakeRecorder();
    const none = { active: false, captureInterrupted: () => {} };
    expect(onSpeechStartedWhileOpen(none, api)).toBe(false);
    const p = api.start(() => {});
    rec.release!();
    await p;
    expect(onSpeechStartedWhileOpen(none, api)).toBe(true);
    expect(api.getState()).toBe("idle");
  });

  test("item 4: Stop / hard reset / toggle off end the session AND close the mic (audio is never sent)", async () => {
    const r = rig();
    const { api, rec } = fakeRecorder();
    r.loop.start();
    const p = api.start(() => {});
    rec.release!();
    await p;
    stopAndDiscard(r.loop, api);
    expect(r.log.stops).toEqual(["user"]);
    expect(api.getState()).toBe("idle");
    expect(rec.onStop).toBeNull();
    // No hands-free session: a plain tap-to-talk capture is still closed (Stop / reset).
    const b = fakeRecorder();
    const q = b.api.start(() => {});
    b.rec.release!();
    await q;
    stopAndDiscard({ active: false, stop: () => { throw new Error("no session to stop"); } }, b.api);
    expect(b.api.getState()).toBe("idle");
    expect(b.rec.onStop).toBeNull();
  });
});

describe("watchdog vs speech-to-text (review round 2)", () => {
  test("item 1: a full-length capture plus slow STT does not trip the listen watchdog", async () => {
    const r = rig();
    r.loop.start();
    r.loop.markListening();
    await r.advance(HANDS_FREE_MAX_LISTEN_MS - 5_000); // utterance ran ~15 s
    r.loop.captureClosed(); // recorder stop callback fired
    await r.advance(HANDS_FREE_MAX_LISTEN_MS); // upload + STT take another 20 s
    expect(r.log.stops).toEqual([]);
    r.loop.captureEnded("speech");
    r.loop.replyDone(false);
    await r.advance(HANDS_FREE_SETTLE_MS);
    expect(r.log.listens).toBe(1);
  });

  test("item 1: STT that never returns is still bounded (reply wait), not hot or forever", async () => {
    const r = rig();
    r.loop.start();
    r.loop.markListening();
    r.loop.captureClosed();
    await r.advance(HANDS_FREE_MAX_REPLY_WAIT_MS - 1);
    expect(r.log.stops).toEqual([]);
    await r.advance(2);
    expect(r.log.stops).toEqual(["stalled"]);
  });

  test("item 1: markListening after the capture already closed does not re-arm the watchdog", async () => {
    const r = rig();
    r.loop.start();
    r.loop.captureClosed();
    r.loop.markListening();
    await r.advance(HANDS_FREE_MAX_LISTEN_MS + 1);
    expect(r.log.stops).toEqual([]);
  });

  test("item 2: a listen() that never resolves is timed out (watchdog armed before listen)", async () => {
    const r = rig();
    r.setListen(() => new Promise<boolean>(() => {}));
    r.loop.start();
    r.loop.captureEnded("silence");
    await r.advance(HANDS_FREE_SETTLE_MS);
    expect(r.log.listens).toBe(1);
    await r.advance(HANDS_FREE_MAX_LISTEN_MS - 1);
    expect(r.log.stops).toEqual([]);
    await r.advance(1);
    expect(r.log.stops).toEqual(["error"]); // onStop (page) cancels the half-open mic
  });
});

describe("speech while a reopen is still opening the mic (review: Bugbot)", () => {
  test("a greeting / replay in that window does not end the session; the cooldown reopens", async () => {
    const r = rig();
    const { api, rec } = fakeRecorder();
    r.setListen(() => {
      r.log.listens++; // (rig counts its own listens only for its default impl)
      return openCapture(r.loop, api, () => {});
    });
    r.loop.start();
    r.loop.captureEnded("silence");
    await r.advance(HANDS_FREE_SETTLE_MS); // reopen begins: recorder is "requesting"
    expect(api.getState()).toBe("requesting");
    const firstRelease = rec.release!;
    // assistant speech starts now
    expect(onSpeechStartedWhileOpen(r.loop, api)).toBe(true);
    expect(api.getState()).toBe("idle");
    firstRelease(); // the cancelled start() finishes; openCapture resolves false
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(r.log.stops).toEqual([]); // NOT stop("error")
    expect(r.loop.active).toBe(true);
    // after the settle delay the loop reopens for real
    await r.advance(HANDS_FREE_SETTLE_MS);
    expect(api.getState()).toBe("requesting");
    rec.release!();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(api.getState()).toBe("listening");
    expect(r.log.stops).toEqual([]);
    expect(r.loop.phase).toBe("listening");
  });

  test("a genuine open failure (not an interruption) still stops the session", async () => {
    const r = rig({}, false);
    r.loop.start();
    r.loop.captureEnded("silence");
    await r.advance(HANDS_FREE_SETTLE_MS);
    expect(r.log.stops).toEqual(["error"]);
  });
});

describe("allowance rejection (the user's own AI allowance is used up)", () => {
  test("an exhausted allowance is a hard stop at the gate: the mic is never reopened", async () => {
    expect(evaluateGate({ ...OK, allowanceExhausted: true } as GateSnapshot)).toEqual({
      kind: "stop",
      reason: "allowance",
    });
    // it wins over a busy assistant, like crisis, and does not hide a crisis card
    expect(evaluateGate({ ...OK, allowanceExhausted: true, speaking: true } as GateSnapshot)).toEqual({
      kind: "stop",
      reason: "allowance",
    });
    expect(evaluateGate({ ...OK, allowanceExhausted: true, crisisCard: true } as GateSnapshot)).toEqual({
      kind: "stop",
      reason: "crisis",
    });
    const r = rig({ allowanceExhausted: true } as Partial<GateSnapshot>);
    r.loop.start();
    r.loop.captureEnded("silence");
    await r.advance(HANDS_FREE_SETTLE_MS);
    expect(r.log.stops).toEqual(["allowance"]);
    expect(r.log.listens).toBe(0);
  });

  test("a refused reply ends the session as 'allowance', not as a generic error", async () => {
    const r = rig();
    r.loop.start();
    r.loop.captureEnded("speech");
    r.loop.replyDone(false, false, "allowance" as HandsFreeStopReason);
    expect(r.log.stops).toEqual(["allowance"]);
    expect(r.loop.lastStopReason).toBe("allowance");
    // nothing is left running: no reopen, no watchdog, no guard timer
    expect(r.pending.size).toBe(0);
    await r.advance(HANDS_FREE_MAX_REPLY_WAIT_MS + HANDS_FREE_MAX_LISTEN_MS);
    expect(r.log.listens).toBe(0);
    expect(r.log.stops).toEqual(["allowance"]);
  });

  test("a failed reply with no reason is still 'error' (unchanged)", () => {
    const r = rig();
    r.loop.start();
    r.loop.captureEnded("speech");
    r.loop.replyDone(false, false);
    expect(r.log.stops).toEqual(["error"]);
  });

  test("no second 'something went wrong' message: the refusal itself was already shown once", () => {
    expect(stopMessage("allowance" as HandsFreeStopReason)).toBeNull();
  });
});
