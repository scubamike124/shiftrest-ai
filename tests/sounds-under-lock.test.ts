// lib/sounds/mixer.ts with a fake AudioContext and a fake <audio> element: in the iPhone app the mix leaves
// through an <audio> element (audible with the silent switch on, allowed to go on when the phone locks), on the
// website through the context as before. No sound is made here; the lock itself is checked on an iPhone.
//   bun test tests/sounds-under-lock.test.ts
import { beforeEach, expect, test } from "bun:test";

type Edge = [string, string];
let edges: Edge[] = [];
let ramps: unknown[][] = [];
let players: FakeAudio[] = [];
let refusePlay = false;
let suspended = 0;
let native = true;

class Node_ {
  constructor(readonly name: string) {}
  connect(to: Node_) { edges.push([this.name, to.name]); return to; }
  disconnect() { edges = edges.filter(([from]) => from !== this.name); }
}
class Param {
  value = 1;
  constructor(readonly name: string) {}
  setTargetAtTime(v: number) { this.value = v; }
  setValueAtTime(v: number, at: number) { ramps.push([this.name, "set", v, at]); }
  linearRampToValueAtTime(v: number, at: number) { ramps.push([this.name, "ramp", v, at]); }
  cancelScheduledValues() { ramps.push([this.name, "cancel"]); }
}
let n = 0;
class Gain extends Node_ { gain: Param; constructor() { super(`gain${(n += 1)}`); this.gain = new Param(this.name); } }
class Any extends Node_ {
  gain = new Param("g"); detune = new Param("d"); frequency = new Param("f"); Q = new Param("q"); buffer = null; loop = false; type = "";
  start() {} stop() {}
}
let ctx: FakeCtx;
let refuseResume = 0;
class FakeCtx {
  onstatechange: (() => void) | null = null;
  constructor() { ctx = this; }
  become(s: string) { this.state = s; this.onstatechange?.(); }
  state = "running"; currentTime = 100; sampleRate = 8000;
  destination = new Node_("speaker");
  resume() { if (refuseResume > 0) { refuseResume -= 1; return Promise.reject(new Error("not yet")); } this.state = "running"; return Promise.resolve(); }
  suspend() { suspended += 1; this.state = "suspended"; return Promise.resolve(); }
  createGain() { return new Gain(); }
  createMediaStreamDestination() { return Object.assign(new Node_("stream"), { stream: "the-stream" }); }
  createBiquadFilter() { return new Any("filter"); }
  createBufferSource() { return new Any("source"); }
  createOscillator() { return new Any("osc"); }
  createBuffer(ch: number, len: number) { return { numberOfChannels: ch, getChannelData: () => new Float32Array(len) }; }
}
class FakeAudio {
  srcObject: unknown = null; paused = true;
  onpause: () => void = () => {};
  addEventListener(_: string, f: () => void) { this.onpause = f; }
  /** iOS pauses it by itself. */
  taken() { this.paused = true; this.onpause(); }
  constructor() { players.push(this); }
  play() { if (refusePlay) return Promise.reject(new Error("refused")); this.paused = false; return Promise.resolve(); }
  pause() { if (!this.paused) { this.paused = true; this.onpause(); } }
}
const g = globalThis as Record<string, unknown>;
g.window = { AudioContext: FakeCtx, get Capacitor() { return { isNativePlatform: () => native }; } };
g.Audio = FakeAudio;

const { Mixer } = await import("../src/lib/sounds/mixer");
const settle = () => new Promise((r) => setTimeout(r, 5));
const into = (to: string) => edges.filter(([, t]) => t === to).length;

beforeEach(() => { edges = []; ramps = []; players = []; refusePlay = false; refuseResume = 0; suspended = 0; native = true; n = 0; });

test("in the app: the mix goes to an <audio> element that plays, and nothing to the context's own output", async () => {
  const m = new Mixer();
  await m.play("brown_noise");
  await settle();
  expect(players.length).toBe(1);
  expect([players[0]!.srcObject, players[0]!.paused]).toEqual(["the-stream", false]);
  expect([into("stream"), into("speaker")]).toEqual([1, 0]);
});

test("in the app: when the last sound stops the player stops too; with one sound left it goes on", async () => {
  const m = new Mixer();
  await m.play("rain");
  await m.play("ocean");
  await m.stop("rain");
  expect([players[0]!.paused, suspended]).toEqual([false, 0]);
  await m.stop("ocean");
  expect([players[0]!.paused, suspended]).toEqual([true, 1]);
  await m.play("rain");
  await settle();
  expect(players[0]!.paused).toBe(false);
});

test("in the app: a player that is refused falls back to the context's output", async () => {
  refusePlay = true;
  const m = new Mixer();
  await m.play("brown_noise");
  await settle();
  expect([into("stream"), into("speaker")]).toEqual([0, 1]);
});

test("the sleep timer's fade is on the audio clock; clearing the timer takes it back", async () => {
  const m = new Mixer();
  await m.play("brown_noise");
  ramps = [];
  m.setSleepTimer(45);
  const [set, ramp] = ramps.slice(-2) as [string, string, number, number][];
  expect([set![1], set![2], Math.round(set![3])]).toEqual(["set", 1, 100 + 45 * 60 - 20]);
  expect([ramp![1], ramp![2], Math.round(ramp![3])]).toEqual(["ramp", 0, 100 + 45 * 60]);
  m.clearTimer();
  expect(ramps.slice(-2).map((r) => r.slice(1))).toEqual([["cancel"], ["set", 1, 100]]);
});

test("on the website nothing changes: the context's own output, no <audio> element", async () => {
  native = false;
  const m = new Mixer();
  await m.play("brown_noise");
  await settle();
  expect([players.length, into("speaker"), into("stream")]).toEqual([0, 1, 0]);
});

test("a phone call or an alarm: the sounds wait and then go on by themselves, also when iOS refuses the first try", async () => {
  const m = new Mixer();
  await m.play("brown_noise");
  await settle();
  players[0]!.taken();
  ctx.become("interrupted");
  await new Promise((r) => setTimeout(r, 800));
  expect([m.isActive("brown_noise"), players[0]!.paused]).toEqual([true, true]);
  refuseResume = 1;
  ctx.become("suspended");
  await settle();
  expect(players[0]!.paused).toBe(true);
  await new Promise((r) => setTimeout(r, 1_100));
  expect([m.isActive("brown_noise"), players[0]!.paused]).toEqual([true, false]);
});

test("headphones taken off: the sounds end, they do not go on aloud", async () => {
  const m = new Mixer();
  await m.play("brown_noise");
  await settle();
  players[0]!.taken();
  await new Promise((r) => setTimeout(r, 1_300));
  expect([m.isActive("brown_noise"), players[0]!.paused]).toEqual([false, true]);
});

test("a voice call: what was on goes on afterwards with the timer's own end; what was stopped meanwhile stays off", async () => {
  const m = new Mixer();
  await m.play("rain");
  await m.play("ocean");
  await settle();
  m.setSleepTimer(30);
  m.pauseForCall();
  expect([players[0]!.paused, ctx.state]).toEqual([true, "suspended"]);
  await new Promise((r) => setTimeout(r, 800));
  expect(m.listActive().length).toBe(2);
  await m.stop("rain");
  ramps = [];
  await m.resumeAfterCall();
  expect([players[0]!.paused, m.isActive("rain"), m.isActive("ocean")]).toEqual([false, false, true]);
  expect(ramps.some((r) => r[1] === "ramp" && r[2] === 0)).toBe(true);
  m.pauseForCall();
  await m.stopAll();
  await m.resumeAfterCall();
  expect(players[0]!.paused).toBe(true);
});

test("without a sound a voice call changes nothing", async () => {
  const m = new Mixer();
  m.pauseForCall();
  await m.resumeAfterCall();
  expect([players.length, suspended]).toEqual([0, 0]);
});

test("no timer: nothing here ever ends the sounds", async () => {
  const m = new Mixer();
  await m.play("brown_noise");
  await settle();
  expect(ramps.filter((r) => r[1] === "ramp")).toEqual([]);
});
