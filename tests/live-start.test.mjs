// What is said before the talk is connected, and the numbers of a talk that ended while the app was being
// left: neither is lost. The real modules; the sound is made up of loud and quiet blocks.
import assert from "node:assert/strict";
import test from "node:test";
import { makeLoader } from "./_ai-route-harness.mjs";

const { SpeechLine, holdSpeech } = makeLoader({}, { Float32Array })("src/lib/live/held-speech.ts");
const MS = 50;
/** One block of sound; `mark` tells which one it is. */
const block = (level, mark = 0) => {
  const b = new Float32Array(8).fill(level);
  b[7] = mark / 1e6 + level;
  return b;
};
const run = (line, n, level, first = 0) =>
  Array.from({ length: n }, (_, i) => line.next(block(level, first + i)));

test("nothing leaves the device before the talk; then every word, in order, from just before the first", () => {
  const line = new SpeechLine(MS);
  assert.ok(run(line, 10, 0.001).every((b) => b === null));
  assert.equal(line.spoke, false);
  assert.ok(run(line, 20, 0.2, 100).every((b) => b === null));
  assert.equal(line.spoke, true);
  assert.equal(line.lagMs, 20 * MS + 300, "and the 300 ms before");
  line.open();
  const out = [...run(line, 20, 0.2, 120), ...run(line, 60, 0.001)];
  const loud = out.filter((b) => b && b[0] > 0.1).map((b) => Math.round((b[7] - b[0]) * 1e6));
  assert.equal(loud.length, 40);
  assert.ok(loud.every((m, i) => Math.abs(m - 100 - i) <= 1));
  assert.equal(line.empty, true);
});

test("the delay is made up for in the pauses, and a pause is long enough to be one", () => {
  const line = new SpeechLine(MS);
  run(line, 20, 0.2);
  run(line, 60, 0.001); // three seconds of thinking
  run(line, 20, 0.2);
  assert.ok(line.lagMs <= 40 * MS + 500 + 600, `${line.lagMs}`);
  line.open();
  const out = run(line, 80, 0.001);
  const gap = out.findLastIndex((b) => b && b[0] > 0.1) - 19 - 20;
  assert.ok(gap * MS >= 500 && gap * MS <= 1000, `${gap * MS}`);
  assert.equal(line.empty, true);
});

test("a loud room is not speech for ever, and quiet speech in a quiet room is", () => {
  const room = new SpeechLine(MS);
  run(room, 400, 0.02);
  assert.ok(room.lagMs === 0 || room.quiet > 500, `${room.lagMs}`);
  const quiet = new SpeechLine(MS);
  run(quiet, 20, 0.0005);
  run(quiet, 5, 0.015);
  assert.equal(quiet.spoke, true);
  const long = new SpeechLine(MS);
  run(long, 2000, 0.2);
  assert.ok(long.lagMs <= 31_000, "at most half a minute is kept");
});

test("recording is said when sound arrives, not when the microphone is promised", () => {
  let node;
  const part = () => ({ connect: (x) => x, disconnect() {}, gain: {} });
  const ctx = {
    sampleRate: 48_000,
    destination: {},
    createMediaStreamSource: part,
    createGain: part,
    createScriptProcessor: () => (node = part()),
    createMediaStreamDestination: () => ({
      stream: { getAudioTracks: () => ["track"], getTracks: () => [] },
    }),
  };
  let on = 0;
  const held = holdSpeech(ctx, {}, () => on++);
  const sound = (level) => {
    const out = new Float32Array(8);
    node.onaudioprocess({
      inputBuffer: { getChannelData: () => new Float32Array(8).fill(level) },
      outputBuffer: { getChannelData: () => out },
    });
    return out;
  };
  for (let i = 0; i < 60; i++) sound(0);
  assert.equal(on, 0, "zeros are not a recording, however long they last");
  sound(0.0001);
  sound(0.2);
  assert.deepEqual([on, held.track, held.spoke()], [1, "track", true]);
  let empty = 0;
  held.open(() => empty++);
  for (let i = 0; i < 40; i++) sound(0);
  assert.equal(empty, 1);
  sound(0.2);
  assert.ok(held.lagMs() > 0 || held.spoke());
  held.release();
  assert.deepEqual([held.lagMs(), held.spoke()], [0, false], "nothing is remembered");
  assert.equal(node.onaudioprocess, null);
  assert.equal(
    holdSpeech({}, {}, () => {}),
    null,
    "a browser without it goes on as before",
  );
});

const store = () => {
  const m = new Map();
  return {
    getItem: (k) => m.get(k) ?? null,
    setItem: (k, v) => m.set(k, v),
    removeItem: (k) => m.delete(k),
  };
};

test("the numbers of a talk arrive, once, also when the app was closed in that moment", async () => {
  const { LiveReports } = makeLoader()("src/lib/live/live-reports.ts");
  const s = store();
  const sent = [];
  let answer = () => Promise.reject(new Error("the app is gone"));
  const put = (b) => (sent.push(JSON.parse(b)), answer());
  await new LiveReports(s, put).add("me", { call: "1", connectMs: 900 });
  for (const status of [401, 429, 503]) {
    answer = async () => status;
    await new LiveReports(s, put).flush("me");
  }
  const next = new LiveReports(s, put);
  assert.equal(next.waiting, 1);
  await next.flush("somebody else");
  assert.equal(sent.length, 4, "never under another account");
  answer = async () => 200;
  await Promise.all([next.flush("me"), next.flush("me")]);
  assert.deepEqual([sent.length, next.waiting], [5, 0]);
  assert.equal(new Set(sent.map((r) => r.row)).size, 1, "always the same id");
  answer = async () => 404;
  await next.add("me", { call: "2" });
  assert.equal(next.waiting, 0, "not wanted: not kept");
});
