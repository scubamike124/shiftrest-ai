// Wiring test for lib/companion/speak.ts: the real module against a fake
// AudioContext, a fake <audio> element and a fake TTS endpoint (real, short
// timers). Proves the pieces fit together in the app: sentence chunks are
// requested ahead, scheduled back to back on the audio clock through the
// existing gain graph, barge-in silences everything, the OpenAI attenuation
// is kept, a JSON "fallback" body is never played as audio, and the plain
// <audio> fallback still speaks when the AudioContext cannot run.
//
//   bun test tests/speak-pipeline.test.ts
import { afterEach, beforeAll, describe, expect, mock, test } from "bun:test";

// ── environment fakes ─────────────────────────────────────────────────
const T0 = performance.now();
const clockNow = () => (performance.now() - T0) / 1000;

type FakeSource = {
  buffer: { duration: number; label: string } | null;
  startedAt: number | null;
  stopped: boolean;
  gain: number;
  onended: (() => void) | null;
  endAt?: number;
  ended?: boolean;
};
const sources: FakeSource[] = [];
let ctxState: "running" | "suspended" | "interrupted" = "running";
// The audio clock can be frozen to model an iOS interruption (call, Siri, lock).
let ctxFrozenAt: number | null = null;
let ctxOffset = 0;
const ctxNow = () => ctxFrozenAt ?? clockNow() - ctxOffset;
let lastCtx: { onstatechange?: (() => void) | null } | null = null;
function freezeCtx() {
  ctxFrozenAt = ctxNow();
  ctxState = "interrupted";
  (lastCtx as unknown as { onstatechange?: () => void })?.onstatechange?.();
}
function unfreezeCtx() {
  if (ctxFrozenAt !== null) ctxOffset = clockNow() - ctxFrozenAt;
  ctxFrozenAt = null;
  ctxState = "running";
  (lastCtx as unknown as { onstatechange?: () => void })?.onstatechange?.();
}

class FakeGain {
  gain = { value: 1 };
  owner: FakeSource | null = null;
  connect(n: unknown) {
    void n;
  }
  disconnect() {}
}
class FakeCtx {
  onstatechange: (() => void) | null = null;
  constructor() {
    lastCtx = this as { onstatechange?: (() => void) | null };
  }
  sampleRate = 44100;
  destination = {};
  get state() {
    return ctxState;
  }
  get currentTime() {
    return ctxNow();
  }
  resume() {
    resumeCalls++;
    return ctxState === "running" ? Promise.resolve() : new Promise<void>(() => undefined);
  }
  createGain() {
    return new FakeGain();
  }
  createWaveShaper() {
    return { curve: null, oversample: "", connect() {} };
  }
  createAnalyser() {
    return {
      fftSize: 0,
      smoothingTimeConstant: 0,
      connect() {},
      getByteTimeDomainData(b: Uint8Array) {
        b.fill(128);
      },
    };
  }
  createBuffer(_c: number, frames: number, sr: number) {
    return { duration: frames / sr, getChannelData: () => new Float32Array(frames), label: "warm" };
  }
  createMediaElementSource(audio: FakeAudio) {
    routed.add(audio);
    return { connect() {} };
  }
  createBufferSource() {
    const gainNode: { current: FakeGain | null } = { current: null };
    const s: FakeSource = {
      buffer: null,
      startedAt: null,
      stopped: false,
      gain: 1,
      onended: null,
    };
    sources.push(s);
    const api = {
      get buffer() {
        return s.buffer;
      },
      set buffer(b: FakeSource["buffer"]) {
        s.buffer = b;
      },
      get onended() {
        return s.onended;
      },
      set onended(f: (() => void) | null) {
        s.onended = f;
      },
      connect(n: FakeGain) {
        gainNode.current = n;
        n.owner = s;
      },
      disconnect() {},
      start(when?: number) {
        s.startedAt = when ?? ctxNow();
        s.endAt = s.startedAt + (s.buffer?.duration ?? 0);
      },
      stop() {
        s.stopped = true;
      },
      get _gain() {
        return gainNode.current?.gain.value ?? 1;
      },
    };
    Object.defineProperty(s, "api", { value: api });
    return api;
  }
  decodeAudioData(ab: ArrayBuffer) {
    const meta = JSON.parse(new TextDecoder().decode(ab)) as { dur: number; label: string };
    if ([...corruptLabels].some((l) => meta.label.toLowerCase().includes(l)))
      return Promise.reject(new Error("EncodingError"));
    return Promise.resolve({ duration: meta.dur, label: meta.label });
  }
}

let resumeCalls = 0;
let holdEnded = false; // withhold `onended` (frozen/lost) while the audio clock keeps going
let hangNextPlay = false; // the next <audio>.play() never settles
const htmlPlays: string[] = [];
const routed = new WeakSet<FakeAudio>();
const playedElements: FakeAudio[] = [];
const corruptLabels = new Set<string>();
class FakeAudio {
  src = "";
  volume = 1;
  preload = "";
  crossOrigin = "";
  onended: (() => void) | null = null;
  onerror: (() => void) | null = null;
  setAttribute() {}
  pause() {}
  load() {}
  play() {
    htmlPlays.push(this.src);
    playedElements.push(this);
    if (hangNextPlay) {
      hangNextPlay = false;
      return new Promise<void>(() => undefined);
    }
    const label = this.src;
    if (label.startsWith("data:")) return Promise.resolve();
    setTimeout(() => this.onended?.(), 25);
    return Promise.resolve();
  }
}

// Device voice: records real-time intervals so overlap with web clips can be detected.
const deviceSpoken: Array<{ text: string; start: number; end: number }> = [];
let deviceMs = 300;
function installSpeechSynthesis(w: object) {
  const timers: Array<ReturnType<typeof setTimeout>> = [];
  (w as Record<string, unknown>).speechSynthesis = {
    speak: (u: { text: string; onstart?: () => void; onend?: () => void }) => {
      const rec = { text: u.text, start: 0, end: 0 };
      timers.push(
        setTimeout(() => {
          rec.start = ctxNow();
          deviceSpoken.push(rec);
          u.onstart?.();
          timers.push(
            setTimeout(() => {
              rec.end = ctxNow();
              u.onend?.();
            }, deviceMs),
          );
        }, 0),
      );
    },
    cancel: () => timers.splice(0).forEach(clearTimeout),
    getVoices: () => [],
  };
}

class FakeWindow extends EventTarget {
  localStorage = (() => {
    const m = new Map<string, string>();
    return {
      getItem: (k: string) => m.get(k) ?? null,
      setItem: (k: string, v: string) => void m.set(k, v),
      removeItem: (k: string) => void m.delete(k),
    };
  })();
  AudioContext = FakeCtx;
}
const events: Array<{ type: string; detail: unknown }> = [];

// ── fake TTS endpoint ────────────────────────────────────────────────
type Call = { url: string; text: string; at: number; aborted: boolean; done: boolean };
let calls: Call[] = [];
let latencyMs = 40;
let clipSeconds = 0.25; // fake clip length (real time!)
let respond: (text: string, url: string) => "audio" | "json200" | "error500" = () => "audio";

function fakeFetch(url: string, init: { body: string; signal?: AbortSignal }) {
  const body = JSON.parse(init.body) as { text: string };
  const call: Call = { url, text: body.text, at: clockNow(), aborted: false, done: false };
  calls.push(call);
  return new Promise<Response>((resolve, reject) => {
    const t = setTimeout(() => {
      call.done = true;
      const kind = respond(body.text, url);
      if (kind === "json200") {
        resolve(
          new Response(JSON.stringify({ fallback: true, reason: "unavailable" }), {
            status: 200,
            headers: { "content-type": "application/json" },
          }),
        );
      } else if (kind === "error500") {
        resolve(new Response("nope", { status: 500 }));
      } else {
        resolve(
          new Response(
            new Blob([
              JSON.stringify({ dur: clipSeconds, label: body.text, pad: "x".repeat(300) }),
            ]),
            {
              status: 200,
              headers: { "content-type": "audio/mpeg" },
            },
          ),
        );
      }
    }, latencyMs);
    init.signal?.addEventListener("abort", () => {
      if (call.done) return;
      clearTimeout(t);
      call.aborted = true;
      reject(new DOMException("aborted", "AbortError"));
    });
  });
}

mock.module("../src/integrations/supabase/client", () => ({
  supabase: { auth: { getSession: async () => ({ data: { session: { access_token: "t" } } }) } },
}));

// The consent-gated fetch the Companion uses for every TTS request: this suite has AI data
// sharing allowed, so it is a straight pass-through to the faked network (the refusal path is
// covered in voice-fallback.test.ts).
mock.module("../src/lib/ai/consent-client", () => ({
  aiFetchBackground: (input: RequestInfo | URL, init?: RequestInit) =>
    globalThis.fetch(input, init),
}));

let speak: typeof import("../src/lib/companion/speak").speak;
let speakQueued: typeof import("../src/lib/companion/speak").speakQueued;
let stopSpeaking: typeof import("../src/lib/companion/speak").stopSpeaking;
let beginSpeakTurn: typeof import("../src/lib/companion/speak").beginSpeakTurn;
let setStallGiveUpMsForTests: typeof import("../src/lib/companion/speak").setStallGiveUpMsForTests;

beforeAll(async () => {
  const w = new FakeWindow();
  const g = globalThis as unknown as Record<string, unknown>;
  g.window = w;
  g.localStorage = w.localStorage;
  g.Audio = FakeAudio;
  g.fetch = fakeFetch;
  g.requestAnimationFrame = (f: () => void) => setTimeout(f, 16) as unknown as number;
  g.cancelAnimationFrame = (n: number) =>
    clearTimeout(n as unknown as ReturnType<typeof setTimeout>);
  URL.createObjectURL = (() => "blob:fake") as typeof URL.createObjectURL;
  URL.revokeObjectURL = (() => undefined) as typeof URL.revokeObjectURL;
  for (const type of [
    "companion:voice-status",
    "companion:turn-ended",
    "companion:speaking-text",
  ]) {
    w.addEventListener(type, (e) => events.push({ type, detail: (e as CustomEvent).detail }));
  }
  // Fires `onended` from the (freezable) audio clock, like a real context.
  setInterval(() => {
    for (const src of sources) {
      if (holdEnded) continue;
      if (src.startedAt === null || src.stopped || src.ended || src.endAt === undefined) continue;
      if (ctxNow() >= src.endAt) {
        src.ended = true;
        src.onended?.();
      }
    }
  }, 10);
  g.SpeechSynthesisUtterance = class {
    text: string;
    lang = "";
    rate = 1;
    volume = 1;
    voice: unknown = null;
    onstart: (() => void) | null = null;
    onend: (() => void) | null = null;
    onerror: ((e: { error: string }) => void) | null = null;
    constructor(text: string) {
      this.text = text;
    }
  };
  installSpeechSynthesis(w);
  const mod = await import("../src/lib/companion/speak");
  ({ speak, speakQueued, stopSpeaking, beginSpeakTurn, setStallGiveUpMsForTests } = mod);
});

afterEach(() => {
  stopSpeaking();
  sources.length = 0;
  calls = [];
  events.length = 0;
  htmlPlays.length = 0;
  playedElements.length = 0;
  unfreezeCtx();
  holdEnded = false;
  hangNextPlay = false;
  ctxOffset = 0;
  deviceSpoken.length = 0;
  deviceMs = 300;
  setStallGiveUpMsForTests(4000);
  installSpeechSynthesis(globalThis.window);
  latencyMs = 40;
  clipSeconds = 0.25;
  respond = () => "audio";
  (globalThis as unknown as { window: FakeWindow }).window.localStorage.removeItem(
    "companion.tts.provider",
  );
  void import("../src/lib/companion/tts-fetch").then((m) => m.resetTtsProviderHealth());
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const realSources = () => sources.filter((s) => s.buffer && s.buffer.label !== "warm");
const REPLY =
  "That sounds like a rough night, and I am glad you told me. Let us start small tonight. Dim the lights an hour before bed. Put your phone across the room.";

const B1 = "Barge in one: this sentence is long enough to be its own chunk right here.";
const B2 = "Barge in two: this sentence is also long enough to be its own chunk here.";
const B3 = "Barge in three: this sentence is long enough to be its own chunk as well.";
const S1 = "The first sentence is long enough to be a chunk on its own for sure.";
const S2 = "The second sentence is also long enough to be a chunk on its own right.";
const S3 = "The third sentence is long enough to follow the device voice cleanly now.";

describe("speak.ts pipeline wiring", () => {
  test("a multi-sentence reply is requested ahead and scheduled back to back on the audio clock", async () => {
    latencyMs = 120;
    clipSeconds = 0.5;
    await speak(REPLY);
    const clips = realSources();
    expect(clips.length).toBe(3);
    for (let i = 1; i < clips.length; i++) {
      const prevEnd = clips[i - 1].startedAt! + clips[i - 1].buffer!.duration;
      const gapMs = (clips[i].startedAt! - prevEnd) * 1000;
      // Scheduled on the audio clock: contiguous (0 ms), never a provider round trip.
      expect(Math.abs(gapMs)).toBeLessThan(5);
    }
    // Requests for later sentences went out before the first clip finished.
    const firstEnd = clips[0].startedAt! + clips[0].buffer!.duration;
    expect(calls[2].at).toBeLessThan(firstEnd + 0.05);
    expect(calls.filter((c) => c.url === "/api/tts").length).toBe(3);
    expect(events.filter((e) => e.type === "companion:turn-ended").length).toBe(1);
    expect(
      events.find(
        (e) =>
          e.type === "companion:voice-status" &&
          (e.detail as { status: string }).status === "started",
      ),
    ).toBeTruthy();
  });

  test("speakQueued of streamed pre-chunked sentences starts on the first one", async () => {
    latencyMs = 60;
    clipSeconds = 0.4;
    beginSpeakTurn();
    speakQueued("First sentence of the reply is here.", { preChunked: true });
    await sleep(30);
    speakQueued("Second sentence arrives a little later.", { preChunked: true });
    await sleep(30);
    speakQueued("And the third one closes it out.", { preChunked: true });
    await sleep(900);
    const clips = realSources();
    expect(clips.length).toBe(3);
    const gaps = clips
      .slice(1)
      .map((c, i) => (c.startedAt! - (clips[i].startedAt! + clips[i].buffer!.duration)) * 1000);
    for (const g of gaps) expect(Math.abs(g)).toBeLessThan(5);
  });

  test("speakQueued reports whether anything was queued (text that normalizes to nothing never drains)", async () => {
    beginSpeakTurn();
    const before = calls.length;
    expect(speakQueued("##", { preChunked: true })).toBe(false); // markdown-only: normalizes to ""
    expect(speakQueued("   ", { preChunked: true })).toBe(false);
    await sleep(80);
    expect(calls.length).toBe(before); // no request, no queue left behind
    expect(speakQueued("A real sentence to speak.", { preChunked: true })).toBe(true);
    await sleep(300);
    stopSpeaking();
  });

  test("stopSpeaking (barge-in) aborts EVERY in-flight request, silences scheduled clips, caches nothing", async () => {
    latencyMs = 150;
    clipSeconds = 2;
    void speak(`${B1} ${B2} ${B3}`);
    await sleep(60); // requests in flight, nothing back yet
    const inFlight = calls.filter((c) => !c.done);
    expect(inFlight.length).toBeGreaterThan(0);
    stopSpeaking();
    await sleep(300);
    expect(inFlight.every((c) => c.aborted)).toBe(true);
    expect(realSources().length).toBe(0); // nothing from the dead turn was scheduled
    // and a barge-in is not a provider failure: no cool-down was started
    const tf = await import("../src/lib/companion/tts-fetch");
    expect(tf.isTtsProviderCoolingDown("openai")).toBe(false);
  });

  test("barge-in after clips are scheduled silences them and aborts the later requests", async () => {
    latencyMs = 80;
    clipSeconds = 2;
    void speak(`${B1} ${B2} ${B3} Plus a unique closing sentence for the second barge-in test.`);
    await sleep(220);
    expect(realSources().length).toBeGreaterThan(0);
    const pending = calls.filter((c) => !c.done);
    stopSpeaking();
    expect(realSources().every((s) => s.stopped)).toBe(true);
    await sleep(300);
    expect(pending.every((c) => c.aborted)).toBe(true);
    const after = realSources().length;
    await sleep(300);
    expect(realSources().length).toBe(after);
  });

  test("a JSON 200 'fallback' body from /api/tts is skipped, never decoded as audio", async () => {
    delete (globalThis.window as unknown as Record<string, unknown>).speechSynthesis; // no device voice
    respond = (text) => (text.includes("lavender") ? "json200" : "audio");
    clipSeconds = 0.2;
    await speak(
      "Let us try something gentle for the evening hours. A little lavender tea might help you settle. Then we can do a short breathing exercise together.",
    );
    expect(realSources().length).toBe(2);
    const failed = events.filter(
      (e) =>
        e.type === "companion:voice-status" && (e.detail as { status: string }).status === "failed",
    );
    expect(failed.length).toBeGreaterThan(0);
  });

  test("identical sentences are fetched once (cache / in-flight join)", async () => {
    clipSeconds = 0.2;
    await speak("Take a slow breath in.");
    await speak("Take a slow breath in.");
    expect(calls.filter((c) => c.text.includes("slow breath")).length).toBe(1);
    expect(realSources().length).toBe(2);
  });

  test("falls back to plain <audio> playback when the AudioContext cannot run", async () => {
    const { prepareVoicePlayback } = await import("../src/lib/companion/speak");
    prepareVoicePlayback();
    expect(htmlPlays[0]).toMatch(/^data:audio/);
    // WebKit must be able to decode the entire declared PCM payload.
    const wav = Uint8Array.from(atob(htmlPlays[0].split(",")[1]), (c) => c.charCodeAt(0));
    const header = new DataView(wav.buffer);
    expect(header.getUint32(4, true)).toBe(wav.length - 8);
    expect(header.getUint32(40, true)).toBe(wav.length - 44);
    expect(wav.subarray(44).every((sample) => sample === 0)).toBe(true);
    const primed = playedElements[0];
    expect(primed.volume).toBe(1);
    ctxState = "suspended";
    clipSeconds = 0.2;
    await speak("Hello there, this is a short reply. And here is another sentence for you.");
    expect(realSources().length).toBe(0);
    expect(htmlPlays.slice(1)).toEqual(["blob:fake", "blob:fake"]);
    expect(playedElements.every((element) => element === primed)).toBe(true);
    expect(routed.has(primed)).toBe(false);
  });

  test("every request goes through the provider chain: a cooling-down provider is not called by prefetch", async () => {
    const tf = await import("../src/lib/companion/tts-fetch");
    tf.resetTtsProviderHealth();
    // The user opted in to ElevenLabs; it is down (500). OpenAI works.
    (globalThis as unknown as { window: FakeWindow }).window.localStorage.setItem(
      "companion.tts.provider",
      "elevenlabs",
    );
    respond = (_text, url) => (url === "/api/tts-elevenlabs" ? "error500" : "audio");
    clipSeconds = 0.3;
    latencyMs = 60;
    await speak(
      "The first idea for tonight is to keep the room cool and quiet. The second idea is to stop screens an hour before bed. The third idea is to write down tomorrow's worries. The fourth idea is a slow breathing routine.",
    );
    const eleven = calls.filter((c) => c.url === "/api/tts-elevenlabs").length;
    const openai = calls.filter((c) => c.url === "/api/tts").length;
    // At most the first two (concurrent) requests found ElevenLabs healthy; once it
    // cooled down, prefetched chunks never called it again.
    expect(eleven).toBeLessThanOrEqual(2);
    expect(eleven).toBeGreaterThan(0);
    expect(openai).toBe(4);
    expect(tf.isTtsProviderCoolingDown("elevenlabs")).toBe(true);
    expect(realSources().length).toBe(4);
  });

  test("web -> device voice -> web: chunks never overlap and the gap stays bounded", async () => {
    clipSeconds = 0.4;
    deviceMs = 300;
    // The provider cannot speak the middle sentence: the iPhone voice does.
    respond = (text) => (text.includes("second sentence") ? "error500" : "audio");
    await speak(`${S1} ${S2} ${S3}`);
    const clips = realSources().map((c) => ({
      s: c.startedAt!,
      e: c.startedAt! + c.buffer!.duration,
      label: "web",
    }));
    expect(clips.length).toBe(2);
    expect(deviceSpoken.length).toBe(1);
    const dev = deviceSpoken[0];
    const timeline = [...clips, { s: dev.start, e: dev.end, label: "device" }].sort(
      (a, b) => a.s - b.s,
    );
    expect(timeline.map((t) => t.label)).toEqual(["web", "device", "web"]);
    for (let i = 1; i < timeline.length; i++) {
      const gapMs = (timeline[i].s - timeline[i - 1].e) * 1000;
      expect(gapMs).toBeGreaterThanOrEqual(-5); // NO overlap (was: web clip started on top of the device voice)
      expect(gapMs).toBeLessThan(400); // bounded
    }
  });

  test("interruption: the context freezes mid-reply -> the remainder is spoken by the device voice, the turn ends, no speaking-text while frozen", async () => {
    setStallGiveUpMsForTests(300);
    latencyMs = 20;
    clipSeconds = 0.6;
    deviceMs = 100;
    const done = speak(`${S1} ${S2} ${S3}`);
    await sleep(250); // all three scheduled, first one playing
    expect(realSources().length).toBe(3);
    freezeCtx();
    const frozenAtWall = events.length;
    await done; // must resolve: the turn ends cleanly instead of hanging forever
    const duringFreeze = events
      .slice(frozenAtWall)
      .filter((e) => e.type === "companion:speaking-text");
    // only device-voice chunks (recovered after the grace period) may announce text now
    expect(deviceSpoken.length).toBeGreaterThan(0);
    expect(duringFreeze.length).toBe(deviceSpoken.length);
    expect(events.filter((e) => e.type === "companion:turn-ended").length).toBe(1);
    const last = events.filter((e) => e.type === "companion:voice-status").at(-1);
    expect((last?.detail as { status: string }).status).toBe("ended");
  });

  test("interruption with no device voice: the turn ends cleanly with a failure state the UI can recover from", async () => {
    setStallGiveUpMsForTests(300);
    delete (globalThis.window as unknown as Record<string, unknown>).speechSynthesis;
    latencyMs = 20;
    clipSeconds = 0.6;
    const done = speak(`${S1} ${S2}`);
    await sleep(200);
    freezeCtx();
    await done;
    const statuses = events
      .filter((e) => e.type === "companion:voice-status")
      .map((e) => e.detail as { status: string; reason?: string });
    expect(statuses.some((s) => s.status === "failed" && s.reason === "playback_error")).toBe(true);
    expect(statuses.at(-1)?.status).toBe("ended");
    expect(events.filter((e) => e.type === "companion:turn-ended").length).toBe(1);
  });

  test("a short interruption that recovers before the grace period just continues (no device voice)", async () => {
    setStallGiveUpMsForTests(600);
    latencyMs = 20;
    clipSeconds = 0.4;
    const done = speak(`${S1} ${S2}`);
    await sleep(150);
    freezeCtx();
    await sleep(150);
    unfreezeCtx();
    await done;
    expect(deviceSpoken.length).toBe(0);
    expect(
      events.some(
        (e) =>
          e.type === "companion:voice-status" &&
          (e.detail as { status: string }).status === "failed",
      ),
    ).toBe(false);
  });

  test("audio from the fallback provider is not cached under the requested provider's key", async () => {
    const tf = await import("../src/lib/companion/tts-fetch");
    tf.resetTtsProviderHealth();
    (globalThis as unknown as { window: FakeWindow }).window.localStorage.setItem(
      "companion.tts.provider",
      "elevenlabs",
    );
    const text = "A sentence about warm tea that is long enough to stand alone as a chunk.";
    respond = (_t, url) => (url === "/api/tts-elevenlabs" ? "error500" : "audio");
    await speak(text);
    expect(calls.filter((c) => c.url === "/api/tts-elevenlabs").length).toBe(1);
    // ElevenLabs recovers (health reset = the "tap to hear" banner): a repeat of the SAME
    // sentence must ask ElevenLabs again instead of replaying OpenAI's clip from its key.
    tf.resetTtsProviderHealth();
    respond = () => "audio";
    calls = [];
    await speak(text);
    expect(calls.filter((c) => c.url === "/api/tts-elevenlabs").length).toBe(1);
  });

  test("a clip that fails to decode is evicted from the cache (not replayed)", async () => {
    const text = "A corrupt sentence about cold water that is long enough to be a chunk.";
    corruptLabels.add("corrupt sentence");
    await speak(text);
    expect(htmlPlays.length).toBe(1); // fell back to <audio> for that clip
    corruptLabels.clear();
    calls = [];
    await speak(text);
    expect(calls.length).toBe(1); // fetched again: the bad clip was evicted
    expect(realSources().length).toBe(1);
  });

  const P1 = "Probe one: the first sentence is long enough to be a chunk of its own here.";
  const P2 = "Probe two: the second sentence is long enough to be a chunk of its own here.";
  const P3 = "Probe three: the third sentence is long enough to be a chunk of its own here.";

  test("freeze inside S1 with S2 on the device voice: replay order is S1 (cut), S2, S3, never S2, S1, S3", async () => {
    setStallGiveUpMsForTests(300);
    latencyMs = 20;
    clipSeconds = 0.6;
    deviceMs = 100;
    respond = (text) => (text.includes("Probe two") ? "error500" : "audio");
    const done = speak(`${P1} ${P2} ${P3}`);
    await sleep(250);
    freezeCtx();
    await done;
    const order = deviceSpoken.map((d) => (d.text.match(/Probe (one|two|three)/) ?? [])[1]);
    expect(order).toEqual(["one", "two", "three"]);
    // and nothing overlapped: each device utterance starts after the previous ended
    for (let i = 1; i < deviceSpoken.length; i++) {
      expect(deviceSpoken[i].start).toBeGreaterThanOrEqual(deviceSpoken[i - 1].end - 0.005);
    }
  });

  test("a clip the audio clock already played to its end is not replayed after an interruption", async () => {
    setStallGiveUpMsForTests(100); // fires before the end-of-clip watchdog would have ended S1
    latencyMs = 20;
    clipSeconds = 0.3;
    deviceMs = 100;
    holdEnded = true; // `onended` is lost: only the audio clock knows S1 is over
    const done = speak(
      `${P1.replace("Probe one", "Played one")} ${P2.replace("Probe two", "Played two")}`,
    );
    await sleep(450); // S1 (0 to 0.3 s) is over by the clock, S2 (0.3 to 0.6 s) is mid-way
    freezeCtx();
    await done;
    const order = deviceSpoken.map((d) => (d.text.match(/Played (one|two)/) ?? [])[1]);
    expect(order).toEqual(["two"]); // only the cut clip is replayed
    expect(events.filter((e) => e.type === "companion:turn-ended").length).toBe(1);
  });

  test("a 'suspended' statechange asks the context to resume", async () => {
    clipSeconds = 0.1;
    await speak("A short sentence that is long enough to start the audio context for this test.");
    const before = resumeCalls;
    ctxState = "suspended";
    lastCtx?.onstatechange?.();
    expect(resumeCalls).toBeGreaterThan(before);
    ctxState = "interrupted";
    const mid = resumeCalls;
    lastCtx?.onstatechange?.();
    expect(resumeCalls).toBeGreaterThan(mid);
  });

  test("a hung <audio>.play() does not block the chunks behind it", async () => {
    setStallGiveUpMsForTests(200);
    ctxState = "suspended"; // <audio> path
    clipSeconds = 0.1;
    hangNextPlay = true;
    await speak(
      "Hung one: this sentence is long enough to be a chunk of its own right here. Hung two: this sentence is also long enough to be a chunk of its own.",
    );
    expect(htmlPlays.length).toBe(2); // the second chunk still played
    expect(
      events.some(
        (e) =>
          e.type === "companion:voice-status" &&
          (e.detail as { status: string }).status === "failed",
      ),
    ).toBe(true);
  });
});

test("an installed WebKit voice cannot bypass the configured audio provider", async () => {
  const original = window.speechSynthesis.getVoices;
  window.speechSynthesis.getVoices = () => [
    { lang: "en-US", name: "Local", voiceURI: "local", localService: true, default: true },
  ];
  try {
    await speak("A microphone reply should use the selected audio provider.");
    expect(calls.map((c) => c.url)).toEqual(["/api/tts"]);
    expect(deviceSpoken).toHaveLength(0);
  } finally {
    window.speechSynthesis.getVoices = original;
  }
});

// ── canned lines on the device voice (no /api/tts, no allowance) ─────────
describe("deviceOnly lines (greeting repeats, the late cue)", () => {
  const statuses = () =>
    events
      .filter((e) => e.type === "companion:voice-status")
      .map((e) => e.detail as { status: string; reason?: string });

  test("speak(deviceOnly) never calls /api/tts: the phone's voice speaks it and the turn ends cleanly", async () => {
    await speak("Good evening, Sam. I'm here, how can I help this evening?", {
      deviceOnly: true,
    });
    expect(calls).toHaveLength(0);
    // Chunked into sentences like any reply, all of them on the device voice.
    expect(deviceSpoken.map((d) => d.text).join(" ")).toContain("Good evening, Sam");
    expect(deviceSpoken.length).toBeGreaterThan(0);
    expect(statuses().some((s) => s.status === "started")).toBe(true);
    expect(statuses().some((s) => s.status === "failed")).toBe(false);
    expect(events.filter((e) => e.type === "companion:turn-ended").length).toBe(1);
  });

  test("speakQueued(deviceOnly) is queued, never requested from a provider, and can be cut", async () => {
    beginSpeakTurn();
    expect(speakQueued("One moment.", { deviceOnly: true })).toBe(true);
    await sleep(60);
    expect(calls).toHaveLength(0);
    expect(deviceSpoken).toHaveLength(1);
    stopSpeaking();
  });

  test("without a device voice nothing is spoken, nothing is requested, and no failure banner is raised", async () => {
    delete (globalThis.window as unknown as Record<string, unknown>).speechSynthesis;
    expect(speakQueued("One moment.", { deviceOnly: true })).toBe(false);
    await speak("Good evening.", { deviceOnly: true });
    expect(calls).toHaveLength(0);
    expect(statuses().some((s) => s.status === "failed")).toBe(false);
  });

  test("control: an ordinary line still goes to /api/tts (the saving is only for deviceOnly)", async () => {
    await speak("This ordinary reply sentence is requested from the provider.");
    expect(calls.filter((c) => c.url === "/api/tts")).toHaveLength(1);
  });
});
