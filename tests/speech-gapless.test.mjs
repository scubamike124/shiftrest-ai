// Proves the Companion's speech no longer leaves multi-second silences
// between sentences, and measures the before/after on a simulated clock.
//
// The owner's report: "about three to four seconds of silence between
// sentences". Offline we cannot call the TTS provider, so the provider is a
// fake with a configurable latency and the audio device is a fake audio
// clock. Everything is virtual time, so the numbers are exact and repeatable.
//
//   node --experimental-strip-types tests/speech-gapless.test.mjs
//
// "legacy" below is a faithful port of the code this replaced: the
// flushReady() chunker in routes/companion.tsx and drainQueue()/prefetchTts()
// in lib/companion/speak.ts, so the printed before/after compares like with like.

import test from "node:test";
import assert from "node:assert/strict";

const { planChunks, StreamingChunker, CHUNKER_DEFAULTS } = await import(
  new URL("../src/lib/companion/speech-chunker.ts", import.meta.url).href
);
const { GaplessSpeechQueue } = await import(
  new URL("../src/lib/companion/speech-scheduler.ts", import.meta.url).href
);
const { fetchSpeechAudio, resetTtsProviderHealth } = await import(
  new URL("../src/lib/companion/tts-fetch.ts", import.meta.url).href
);
const { SpeechAudioCache } = await import(
  new URL("../src/lib/companion/speech-cache.ts", import.meta.url).href
);

// ── virtual time ────────────────────────────────────────────────────
const flush = () => new Promise((r) => setImmediate(r));

class FakeClock {
  now = 0;
  seq = 0;
  timers = [];
  setTimeout(fn, ms) {
    const t = { at: this.now + Math.max(0, ms), seq: this.seq++, fn, live: true };
    this.timers.push(t);
    return t;
  }
  clearTimeout(t) {
    if (t) t.live = false;
  }
  /** Runs timers (and the promise chains they release) until nothing is left or `until` ms. */
  async run(until = 600_000) {
    await flush();
    for (;;) {
      const live = this.timers.filter((t) => t.live);
      if (!live.length) return;
      live.sort((a, b) => a.at - b.at || a.seq - b.seq);
      const t = live[0];
      if (t.at > until) return;
      t.live = false;
      this.now = Math.max(this.now, t.at);
      t.fn();
      await flush();
    }
  }
}

/** Playback env on a fake audio clock. Mirrors the WebAudio env's scheduling rule. */
class FakeEnv {
  SAFETY_MS = 20;
  tail = 0;
  clips = [];
  stopped = false;
  constructor(clock, decodeMs = 40) {
    this.clock = clock;
    this.decodeMs = decodeMs;
  }
  now() {
    return this.clock.now;
  }
  setTimeout(fn, ms) {
    return this.clock.setTimeout(fn, ms);
  }
  clearTimeout(h) {
    this.clock.clearTimeout(h);
  }
  decode(data) {
    return new Promise((res) => this.clock.setTimeout(() => res(data), this.decodeMs));
  }
  enqueue(p, o) {
    const earliest = this.clock.now + this.SAFETY_MS;
    const start = this.tail > earliest ? this.tail + o.leadMs : earliest;
    const end = start + p.durationMs;
    this.tail = end;
    const clip = { text: p.text, start, end, live: true };
    this.clips.push(clip);
    this.clock.setTimeout(() => clip.live && o.onStart(), start - this.clock.now);
    this.clock.setTimeout(() => clip.live && o.onEnd(), end - this.clock.now);
  }
  stopAll() {
    this.stopped = true;
    for (const c of this.clips) c.live = false;
  }
  gaps() {
    const g = [];
    for (let i = 1; i < this.clips.length; i++) g.push(this.clips[i].start - this.clips[i - 1].end);
    return g;
  }
}

const CHARS_PER_SEC = 14; // ElevenLabs turbo v2.5 at speed 0.88 reads ~14 chars/s
const durationOf = (text) => Math.round((text.length / CHARS_PER_SEC) * 1000);

/** A fake provider: `latency(text, n)` ms per request, honours abort. */
function fakeProvider(clock, latency, log = { inFlight: 0, peak: 0, calls: [] }) {
  let n = 0;
  const fetchAudio = (text, _meta, signal) =>
    new Promise((resolve, reject) => {
      const call = n++;
      log.calls.push({ text, at: clock.now });
      log.inFlight++;
      log.peak = Math.max(log.peak, log.inFlight);
      let done = false;
      const finish = (fn) => {
        if (done) return;
        done = true;
        log.inFlight--;
        fn();
      };
      const ms = latency(text, call);
      if (ms === Infinity) {
        // A request that never answers AND ignores the abort signal.
        return;
      }
      const t = clock.setTimeout(
        () => finish(() => resolve({ text, durationMs: durationOf(text) })),
        ms,
      );
      signal?.addEventListener("abort", () =>
        finish(() => {
          clock.clearTimeout(t);
          reject(new Error("aborted"));
        }),
      );
    });
  return { fetchAudio, log };
}

// A realistic ~620 character reply from the coach (what max_tokens 180 allows).
const REPLY = [
  "That sounds like a rough night, and I'm glad you told me about it.",
  "Let's start small: dim the lights an hour before bed and put your phone across the room.",
  "Your sleep score last night was 6.5 out of 10, mostly because of the late caffeine.",
  "Tonight, try cutting coffee after 2 p.m., Dr. Patel's usual advice for this.",
  "If you're still awake after twenty minutes, get up and read something calm.",
  "I can walk you through a short breathing exercise right now if that would help.",
  "Would you like to try it before we set tonight's wind-down alarm?",
].join(" ");

// ── 1. chunking ────────────────────────────────────────────────────
test("a final model frame releases a short reply before usage and DONE, exactly once", () => {
  for (const lastDelta of ["", " tonight."]) {
    const c = new StreamingChunker();
    assert.deepEqual(c.push("Get some rest"), []);
    assert.deepEqual(c.push(lastDelta, true), [
      { text: "Get some rest" + lastDelta, pauseAfterMs: 0 },
    ]);
    assert.deepEqual(c.flush(), []);
  }
});

test("chunker: first chunk is the first sentence, small, and later chunks are one sentence each", () => {
  const chunks = planChunks(REPLY);
  assert.equal(
    chunks[0].text,
    "That sounds like a rough night, and I'm glad you told me about it.",
  );
  assert.ok(chunks[0].text.length <= CHUNKER_DEFAULTS.firstMaxChars);
  assert.equal(chunks.length, 7);
  for (const c of chunks) assert.ok(c.text.length <= CHUNKER_DEFAULTS.maxChars);
  assert.equal(
    chunks.map((c) => c.text).join(" "),
    REPLY,
    "no words are lost or reordered by chunking",
  );
});

test("chunker: abbreviations, decimals and list numbers are not sentence ends", () => {
  const chunks = planChunks(
    "Dr. Patel said your score is 6.5 today, e.g. better than Monday. 1. First thing is water. Then rest at 7 a.m. tomorrow morning.",
  );
  const joined = chunks.map((c) => c.text);
  assert.ok(
    joined[0].startsWith("Dr. Patel said your score is 6.5 today, e.g. better than Monday."),
  );
  assert.ok(!joined.some((t) => t === "Dr." || t === "e.g." || t === "6." || t === "1."));
  assert.ok(joined.join(" ").includes("7 a.m. tomorrow morning."));
});

test("chunker: a leading ellipsis lead-in and tiny first sentences merge with the next", () => {
  const a = planChunks("… Good morning, Mike. I'm here — how can I help this morning?");
  assert.ok(a[0].text.startsWith("… Good morning, Mike."), a[0].text);
  const b = planChunks("Sure. Let's look at last night's sleep together, one step at a time.");
  assert.equal(b.length, 1, "'Sure.' alone would be a pointless request");
});

test("chunker: a very long sentence is cut at a clause, never mid-word", () => {
  const long =
    "When you wake up in the middle of the night, resist the urge to check the time, because watching the clock tends to raise your heart rate, and a raised heart rate keeps you awake, which is exactly what we are trying to avoid tonight.";
  const chunks = planChunks(long);
  assert.ok(chunks.length >= 2);
  assert.ok(chunks[0].text.length <= CHUNKER_DEFAULTS.firstMaxChars);
  for (const c of chunks) assert.ok(c.text.length <= CHUNKER_DEFAULTS.maxChars);
  assert.equal(chunks.map((c) => c.text).join(" "), long);
  assert.ok(/[,;:]$/.test(chunks[0].text), "cut after a comma: " + chunks[0].text);
});

test("chunker: paragraph breaks add a breath, plain sentences add none", () => {
  const chunks = planChunks(
    "First paragraph is here and it is long enough.\n\nSecond one follows now, calmly.",
  );
  assert.equal(chunks.length, 2);
  assert.equal(chunks[0].pauseAfterMs, CHUNKER_DEFAULTS.paragraphPauseMs);
  assert.equal(chunks[1].pauseAfterMs, 0);
  const plain = planChunks(REPLY);
  assert.ok(plain.every((c) => c.pauseAfterMs === 0));
});

test("chunker: list items become their own chunks", () => {
  const chunks = planChunks(
    "Here is the plan for tonight:\n- Dim the lights an hour before bed\n- Put your phone across the room\n- Read something calm",
  );
  assert.ok(chunks.length >= 3, JSON.stringify(chunks));
});

test("chunker: streaming it character by character gives the same chunks as the whole text", () => {
  const whole = planChunks(REPLY).map((c) => c.text);
  const s = new StreamingChunker();
  const got = [];
  for (const ch of REPLY) got.push(...s.push(ch).map((c) => c.text));
  got.push(...s.flush().map((c) => c.text));
  assert.deepEqual(got, whole);
});

test("chunker: the first chunk is released as soon as its sentence is final, not at the end of the reply", () => {
  const s = new StreamingChunker();
  let firstAt = -1;
  for (let i = 0; i < REPLY.length; i++) {
    if (s.push(REPLY[i]).length && firstAt < 0) firstAt = i;
  }
  const firstSentence = "That sounds like a rough night, and I'm glad you told me about it.";
  // final once the first letter of the next sentence arrived
  assert.equal(firstAt, firstSentence.length + 1);
  assert.ok(firstAt < REPLY.length * 0.15, `first chunk after ${firstAt} of ${REPLY.length} chars`);
});

// ── legacy model (what shipped) ─────────────────────────────────────
/** Port of the old flushReady() in routes/companion.tsx, returning flush events as [charsArrived, text]. */
function legacyChunks(reply, step = 4) {
  const SENTENCE_RE = /[.!?][\s)\]"']*\s/;
  const PARAGRAPH_RE = /\n\s*\n/;
  const MIN = 220;
  const events = [];
  let assistant = "";
  let spoken = 0;
  const flushReady = (force, arrived) => {
    for (;;) {
      const tail = assistant.slice(spoken);
      if (!tail.trim()) return;
      const p = tail.search(PARAGRAPH_RE);
      if (p !== -1) {
        const cut = p + tail.slice(p).match(PARAGRAPH_RE)[0].length;
        events.push([arrived, tail.slice(0, cut).trim()]);
        spoken += cut;
        continue;
      }
      if (tail.length < MIN && !force) return;
      const m = tail.match(SENTENCE_RE);
      if (!m || m.index === undefined) {
        if (!force) return;
        events.push([arrived, tail.trim()]);
        spoken += tail.length;
        return;
      }
      if (m.index + m[0].length < MIN && !force) return;
      const cut = m.index + m[0].length;
      events.push([arrived, tail.slice(0, cut).trim()]);
      spoken += cut;
    }
  };
  for (let i = 0; i < reply.length; i += step) {
    assistant += reply.slice(i, i + step);
    flushReady(false, assistant.length);
  }
  flushReady(true, assistant.length);
  return events;
}

/**
 * Port of drainQueue()/playOnce()/prefetchTts(): one chunk at a time, the next
 * *already queued* chunk is prefetched, playOnce() only looks at the cache
 * (it does not wait for an in-flight prefetch) and then does its own request.
 * HANDOFF_MS is the audio.src swap + ensureContextRunning + play() resolve.
 */
async function simulateLegacy({ clock, latencyMs, streamMsPerChar }) {
  const HANDOFF_MS = 150;
  const events = legacyChunks(REPLY);
  const cache = new Set();
  const queue = [];
  const clips = [];
  let draining = false;
  const fetchInto = async (text, store) => {
    await new Promise((r) => clock.setTimeout(r, latencyMs));
    if (store) cache.add(text);
  };
  const playOnce = async (text) => {
    if (!cache.has(text)) await fetchInto(text, true);
    await new Promise((r) => clock.setTimeout(r, HANDOFF_MS));
    const start = clock.now;
    await new Promise((r) => clock.setTimeout(r, durationOf(text)));
    clips.push({ text, start, end: clock.now });
  };
  const drain = async () => {
    draining = true;
    while (queue.length) {
      const next = queue.shift();
      const upcoming = queue[0];
      if (upcoming) void fetchInto(upcoming, true);
      await playOnce(next);
    }
    draining = false;
  };
  for (const [arrived, text] of events) {
    clock.setTimeout(() => {
      queue.push(text);
      if (!draining) void drain();
    }, arrived * streamMsPerChar);
  }
  await clock.run();
  return { clips, chunks: events.map((e) => e[1]), streamEndMs: REPLY.length * streamMsPerChar };
}

// ── new pipeline harness ────────────────────────────────────────────
async function simulateNew({
  clock,
  latency,
  streamMsPerChar,
  options,
  envDecodeMs,
  providerHook,
  stopAtMs,
}) {
  const env = new FakeEnv(clock, envDecodeMs);
  const prov = fakeProvider(clock, latency);
  const skipped = [];
  let drainedAt = null;
  const q = new GaplessSpeechQueue(
    env,
    prov.fetchAudio,
    {
      onSkip: (c, r) => skipped.push([c.index, r]),
      onDrained: () => (drainedAt = clock.now),
    },
    options,
  );
  providerHook?.(q, prov);
  // The streaming reply: same deltas as the legacy sim, chunker runs per delta.
  const chunker = new StreamingChunker();
  const step = 4;
  const sendAll = (chunks) =>
    chunks.forEach((c) => q.add(c.text, { pauseAfterMs: c.pauseAfterMs }));
  for (let i = 0; i < REPLY.length; i += step) {
    const end = Math.min(REPLY.length, i + step);
    clock.setTimeout(() => sendAll(chunker.push(REPLY.slice(i, end))), end * streamMsPerChar);
  }
  clock.setTimeout(() => sendAll(chunker.flush()), REPLY.length * streamMsPerChar + 1);
  if (stopAtMs !== undefined) clock.setTimeout(() => q.stop(), stopAtMs);
  await clock.run();
  return { env, q, prov, skipped, drainedAt, streamEndMs: REPLY.length * streamMsPerChar };
}

const maxOf = (a) => (a.length ? Math.max(...a) : 0);

// ── 2. before / after ───────────────────────────────────────────────
test("BEFORE: the legacy pipeline leaves a full provider round-trip of silence after the first sentence", async () => {
  const clock = new FakeClock();
  const legacy = await simulateLegacy({ clock, latencyMs: 1500, streamMsPerChar: 7 });
  const gaps = [];
  for (let i = 1; i < legacy.clips.length; i++)
    gaps.push(legacy.clips[i].start - legacy.clips[i - 1].end);
  const firstAudio = legacy.clips[0].start;
  console.log(
    `  legacy @1.5s/request: ${legacy.chunks.length} requests, first audio at ${firstAudio} ms ` +
      `(reply finished streaming at ${legacy.streamEndMs} ms), gaps ms = [${gaps.join(", ")}]`,
  );
  assert.ok(
    firstAudio > legacy.streamEndMs,
    "nothing is spoken until the whole reply has streamed in",
  );
  assert.ok(gaps[0] >= 1500, `first inter-sentence gap ${gaps[0]} ms >= one provider round trip`);
  assert.ok(maxOf(gaps) > 1000);
});

test("AFTER: at 1.5 s per request every inter-sentence gap is below 150 ms", async () => {
  const clock = new FakeClock();
  const r = await simulateNew({ clock, latency: () => 1500, streamMsPerChar: 7 });
  const gaps = r.env.gaps();
  const firstAudio = r.env.clips[0].start;
  console.log(
    `  new    @1.5s/request: ${r.env.clips.length} clips, first audio at ${firstAudio} ms ` +
      `(reply finished streaming at ${r.streamEndMs} ms), gaps ms = [${gaps.join(", ")}], ` +
      `peak concurrent requests = ${r.prov.log.peak}`,
  );
  assert.equal(r.env.clips.length, 7);
  assert.equal(r.skipped.length, 0);
  assert.ok(maxOf(gaps) < 150, `max gap ${maxOf(gaps)} ms`);
  assert.ok(firstAudio < r.streamEndMs, "speech starts while the LLM is still streaming");
  assert.ok(r.drainedAt !== null);
});

test("AFTER: still gapless with a slow provider (3.5 s per request) once the first sentence is playing", async () => {
  const clock = new FakeClock();
  const r = await simulateNew({ clock, latency: () => 3500, streamMsPerChar: 7 });
  const gaps = r.env.gaps();
  const legacyClock = new FakeClock();
  const legacy = await simulateLegacy({ clock: legacyClock, latencyMs: 3500, streamMsPerChar: 7 });
  const lg = [];
  for (let i = 1; i < legacy.clips.length; i++)
    lg.push(legacy.clips[i].start - legacy.clips[i - 1].end);
  console.log(
    `  slow provider 3.5 s: legacy gaps = [${lg.join(", ")}] new gaps = [${gaps.join(", ")}]`,
  );
  assert.ok(maxOf(lg) >= 3500);
  assert.ok(maxOf(gaps) < 150, `max gap ${maxOf(gaps)} ms`);
});

test("concurrency is bounded and requests never run further ahead than the lookahead", async () => {
  const clock = new FakeClock();
  const r = await simulateNew({ clock, latency: () => 1500, streamMsPerChar: 0 });
  assert.ok(r.prov.log.peak <= 2, `peak in flight ${r.prov.log.peak}`);
  // With lookahead 2, chunk n+3 is never requested before chunk n has started playing.
  const startOf = (i) => r.env.clips[i].start;
  r.prov.log.calls.forEach((call, idx) => {
    if (idx >= 3)
      assert.ok(
        call.at >= startOf(idx - 3) - 1,
        `request ${idx} at ${call.at} before chunk ${idx - 3} started`,
      );
  });
});

// ── 3. robustness ───────────────────────────────────────────────────
test("a chunk that never answers does not deadlock the reply (timeout, retry, skip, carry on)", async () => {
  const clock = new FakeClock();
  const r = await simulateNew({
    clock,
    latency: (text) => (text.startsWith("Your sleep score") ? Infinity : 1500),
    streamMsPerChar: 7,
  });
  assert.equal(r.skipped.length, 1, "the dead chunk is skipped (silence cap or request timeout)");
  assert.ok(["late", "failed"].includes(r.skipped[0][1]));
  assert.equal(r.env.clips.length, 6, "all the other sentences are still spoken");
  assert.ok(r.drainedAt !== null, "the queue drains");
  assert.ok(r.drainedAt < 90_000, `drained at ${r.drainedAt} ms (bounded)`);
});

test("a chunk that errors is retried once, then skipped, and later chunks still play", async () => {
  const clock = new FakeClock();
  const env = new FakeEnv(clock);
  const skipped = [];
  const calls = {};
  const q = new GaplessSpeechQueue(
    env,
    async (text) => {
      calls[text] = (calls[text] ?? 0) + 1;
      await new Promise((res) => clock.setTimeout(res, 500));
      if (text.startsWith("bad")) throw new Error("network");
      return { text, durationMs: 3000 };
    },
    { onSkip: (c, why) => skipped.push([c.index, why]) },
  );
  ["one sentence here", "bad sentence here", "three sentence here"].forEach((t) => q.add(t));
  await clock.run();
  assert.deepEqual(skipped, [[1, "failed"]]);
  assert.equal(calls["bad sentence here"], 2, "retried exactly once");
  assert.equal(env.clips.length, 2);
});

test("a provider that answers null (nothing to play) is skipped without a retry", async () => {
  const clock = new FakeClock();
  const env = new FakeEnv(clock);
  const calls = [];
  const skipped = [];
  const q = new GaplessSpeechQueue(
    env,
    async (text) => {
      calls.push(text);
      return text === "nope" ? null : { text, durationMs: 1000 };
    },
    { onSkip: (c, why) => skipped.push([c.index, why]) },
  );
  q.add("nope");
  q.add("fine");
  await clock.run();
  assert.deepEqual(calls, ["nope", "fine"]);
  assert.deepEqual(skipped, [[0, "failed"]]);
  assert.equal(env.clips.length, 1);
});

test("a chunk that is simply late is skipped after lateSkipMs of silence rather than stalling forever", async () => {
  const clock = new FakeClock();
  const env = new FakeEnv(clock);
  const skipped = [];
  const q = new GaplessSpeechQueue(
    env,
    (text, _m, signal) =>
      new Promise((resolve, reject) => {
        const ms = text === "slow one" ? 9000 : 300; // < requestTimeoutMs, but > lateSkipMs
        const t = clock.setTimeout(() => resolve({ text, durationMs: 2000 }), ms);
        signal.addEventListener("abort", () => {
          clock.clearTimeout(t);
          reject(new Error("aborted"));
        });
      }),
    { onSkip: (c, why) => skipped.push([c.index, why]) },
    { lateSkipMs: 4000 },
  );
  q.add("first one");
  q.add("slow one");
  q.add("third one");
  await clock.run();
  assert.deepEqual(skipped, [[1, "late"]]);
  assert.equal(env.clips.length, 2);
  const gap = env.clips[1].start - env.clips[0].end;
  assert.ok(
    gap <= 4000 + 100,
    `silence is capped at lateSkipMs, then the third plays (gap ${gap})`,
  );
});

test("stop() (barge-in) aborts in-flight requests, silences scheduled audio and plays nothing more", async () => {
  const clock = new FakeClock();
  const r = await simulateNew({ clock, latency: () => 1500, streamMsPerChar: 7, stopAtMs: 4000 });
  assert.equal(r.env.stopped, true);
  assert.equal(r.prov.log.inFlight, 0, "no request left in flight");
  const heard = r.env.clips.filter((c) => c.live);
  assert.equal(heard.length, 0, "every scheduled clip was cancelled");
  assert.ok(r.q.isStopped);
  assert.equal(r.q.add("late arrival"), -1);
  await r.q.whenDrained(); // resolves immediately after stop
});

test("pauseAfterMs (paragraph breath) is honoured between chunks but not added inside a paragraph", async () => {
  const clock = new FakeClock();
  const env = new FakeEnv(clock);
  const q = new GaplessSpeechQueue(env, async (text) => ({ text, durationMs: 4000 }));
  q.add("sentence one is here", { pauseAfterMs: 0 });
  q.add("sentence two is here", { pauseAfterMs: 220 });
  q.add("sentence three is here", { pauseAfterMs: 0 });
  await clock.run();
  const g = env.gaps();
  assert.ok(g[0] === 0, `inside a paragraph: ${g[0]}`);
  assert.ok(g[1] === 220, `after a paragraph: ${g[1]}`);
});

test("cache: identical sentences are fetched once, even when requested while the first is still in flight", async () => {
  const clock = new FakeClock();
  const cache = new SpeechAudioCache(30);
  let calls = 0;
  const loader = (text) => async (signal) => {
    calls++;
    await new Promise((res, rej) => {
      const t = clock.setTimeout(res, 1500);
      signal.addEventListener("abort", () => {
        clock.clearTimeout(t);
        rej(new Error("aborted"));
      });
    });
    return { text, durationMs: 2000 };
  };
  const a = cache.get("k", loader("Take a slow breath in."));
  const b = cache.get("k", loader("Take a slow breath in.")); // joins the in-flight request
  await clock.run();
  const [ra, rb] = await Promise.all([a, b]);
  assert.equal(calls, 1);
  assert.equal(ra, rb);
  const c = await cache.get("k", loader("x")); // now a plain cache hit
  assert.equal(c, ra);
  assert.equal(calls, 1);
});

test("cache: the shared request is aborted only when every consumer has aborted; null is not cached", async () => {
  const clock = new FakeClock();
  const cache = new SpeechAudioCache(30);
  let aborted = false;
  const loader = async (signal) =>
    new Promise((res, rej) => {
      const t = clock.setTimeout(() => res({ ok: 1 }), 1500);
      signal.addEventListener("abort", () => {
        aborted = true;
        clock.clearTimeout(t);
        rej(new Error("aborted"));
      });
    });
  const c1 = new AbortController();
  const c2 = new AbortController();
  const p1 = cache.get("k", loader, c1.signal).catch((e) => e.message);
  const p2 = cache.get("k", loader, c2.signal);
  c1.abort();
  await flush();
  assert.equal(aborted, false, "one consumer leaving does not cancel the shared request");
  await clock.run();
  assert.deepEqual(await p2, { ok: 1 });
  assert.equal(await p1, "aborted");

  const c3 = new AbortController();
  const p3 = cache.get("z", loader, c3.signal).catch((e) => e.message);
  c3.abort();
  assert.equal(await p3, "aborted");
  assert.equal(aborted, true, "last consumer leaving aborts the request");
  assert.equal(cache.inflightCount, 0);

  assert.equal(await cache.get("n", async () => null), null);
  assert.equal(cache.peek("n"), undefined);
});

// ── 4. combined with the provider chain (tts-fetch.ts) ──────────────
/** The real fetchSpeechAudio() chain against fake endpoints on the virtual clock. */
function chainFetcher(clock, behave) {
  const calls = [];
  const fetchImpl = (url, init) =>
    new Promise((resolve) => {
      const text = JSON.parse(init.body).text;
      const b = behave(url, text);
      calls.push({ url, text, at: clock.now });
      clock.setTimeout(() => {
        if (b.kind === "audio") {
          resolve(
            new Response(new Blob([new Uint8Array(512)]), {
              status: 200,
              headers: { "content-type": "audio/mpeg" },
            }),
          );
        } else {
          resolve(
            new Response(JSON.stringify({ reason: "unavailable" }), {
              status: b.status ?? 502,
              headers: { "content-type": "application/json" },
            }),
          );
        }
      }, b.ms);
    });
  const fetchAudio = async (text) => {
    const r = await fetchSpeechAudio({
      text,
      mode: "normal",
      token: "t",
      preferred: "elevenlabs",
      voices: {},
      fetchImpl,
      isOnline: () => true,
    });
    return r.ok ? { text, durationMs: durationOf(text) } : null;
  };
  return { fetchAudio, calls };
}

async function runChain({ behave, recover }) {
  resetTtsProviderHealth();
  const clock = new FakeClock();
  const env = new FakeEnv(clock);
  const { fetchAudio, calls } = chainFetcher(clock, behave);
  const skipped = [];
  let drainedAt = null;
  const q = new GaplessSpeechQueue(
    env,
    fetchAudio,
    {
      recover,
      onSkip: (c, why) => skipped.push([c.index, why]),
      onDrained: () => (drainedAt = clock.now),
    },
    { requestTimeoutMs: 30_000, maxAttempts: 1, lateSkipMs: 12_000 },
  );
  const chunker = new StreamingChunker();
  const send = (cs) => cs.forEach((c) => q.add(c.text, { pauseAfterMs: c.pauseAfterMs }));
  for (let i = 0; i < REPLY.length; i += 4) {
    const end = Math.min(REPLY.length, i + 4);
    clock.setTimeout(() => send(chunker.push(REPLY.slice(i, end))), end * 7);
  }
  clock.setTimeout(() => send(chunker.flush()), REPLY.length * 7 + 1);
  await clock.run();
  return { env, calls, skipped, drainedAt };
}

test("chain: primary fails, second provider succeeds: still gapless after the first sentence", async () => {
  const r = await runChain({
    behave: (url) =>
      url === "/api/tts-elevenlabs" ? { kind: "error", ms: 800 } : { kind: "audio", ms: 1500 },
  });
  const gaps = r.env.gaps();
  console.log(`  chain EL 502 (0.8 s) -> OpenAI (1.5 s): gaps ms = [${gaps.join(", ")}]`);
  assert.equal(r.env.clips.length, 7);
  assert.equal(r.skipped.length, 0);
  assert.ok(maxOf(gaps) < 150, `max gap ${maxOf(gaps)} ms`);
  // the failing primary is cooled down, not retried for every sentence
  assert.ok(r.calls.filter((c) => c.url === "/api/tts-elevenlabs").length <= 3);
});

test("chain: every provider fails: each chunk is spoken by the device voice, no deadlock", async () => {
  const device = [];
  const r = await runChain({
    behave: () => ({ kind: "error", ms: 600 }),
    recover: (chunk) => {
      device.push(chunk.index);
      return { text: chunk.text, durationMs: durationOf(chunk.text), device: true };
    },
  });
  assert.deepEqual([...device].sort(), [0, 1, 2, 3, 4, 5, 6]);
  // spoken in reply order even though later chunks failed faster (cool-down: no request)
  assert.deepEqual(
    r.env.clips.map((c) => c.text),
    planChunks(REPLY).map((c) => c.text),
  );
  assert.equal(r.env.clips.length, 7, "all seven sentences are heard");
  assert.equal(r.skipped.length, 0);
  assert.ok(r.drainedAt !== null && r.drainedAt < 60_000, `drained at ${r.drainedAt} ms`);
});

test("chain: every provider fails and there is no device voice: chunks are skipped, the queue still drains", async () => {
  const r = await runChain({
    behave: () => ({ kind: "error", ms: 600 }),
    recover: () => null,
  });
  assert.equal(r.skipped.length, 7);
  assert.ok(r.skipped.every(([, why]) => why === "failed"));
  assert.ok(r.drainedAt !== null);
});

test("chain: a provider that answers after the late limit is replaced by the device voice for that chunk only", async () => {
  const recovered = [];
  const r = await runChain({
    behave: (_url, text) =>
      text.startsWith("Your sleep score")
        ? { kind: "audio", ms: 40_000 }
        : { kind: "audio", ms: 1500 },
    recover: (chunk, why) => {
      recovered.push([chunk.index, why]);
      return { text: chunk.text, durationMs: durationOf(chunk.text), device: true };
    },
  });
  assert.deepEqual(recovered, [[2, "late"]]);
  assert.equal(r.env.clips.length, 7);
  assert.ok(r.drainedAt < 60_000);
});

// ── 5. review fixes ────────────────────────────────────────────────
test("chunker: CJK sentence enders end a chunk without a following space, CJK commas are clause cuts", () => {
  const text =
    "今天晚上我们先把房间调暗一点，然后把手机放到离床远一点的地方，这样会更容易入睡。你觉得这样可以吗？我们可以一起试试看！";
  const chunks = planChunks(text);
  assert.ok(chunks.length >= 2, JSON.stringify(chunks));
  assert.equal(
    chunks
      .map((c) => c.text)
      .join("")
      .replace(/\s+/g, ""),
    text.replace(/\s+/g, ""),
  );
  assert.ok(chunks.every((c) => c.text.length <= CHUNKER_DEFAULTS.maxChars));
  assert.ok(chunks[0].text.length <= CHUNKER_DEFAULTS.firstMaxChars);
  const long = "这是一个很长的句子，".repeat(30) + "。";
  const cut = planChunks(long);
  assert.ok(cut.every((c) => c.text.length <= CHUNKER_DEFAULTS.maxChars));
  assert.ok(
    cut.slice(0, -1).every((c) => /[，。]$/.test(c.text)),
    "cut after a CJK comma, not mid-clause",
  );
});

test("chunker: a hard cut never lands inside a URL or a surrogate pair", () => {
  const url =
    "https://example.com/a/very/long/path/that/goes/on/and/on/forever/and/ever/index.html?q=1";
  const text = `${"word ".repeat(22)}${url} and then some more words follow here to finish.`;
  const chunks = planChunks(text);
  assert.ok(chunks.every((c) => c.text.length <= CHUNKER_DEFAULTS.maxChars + 80));
  assert.ok(
    chunks.some((c) => c.text.includes(url)),
    "the URL stays in one piece",
  );
  const emoji = "😀".repeat(300);
  const e = planChunks(emoji);
  for (const c of e)
    assert.ok(!/[\ud800-\udbff]$/.test(c.text) && !/^[\udc00-\udfff]/.test(c.text));
});

test("cache: a value the caller marks not cacheable is returned but not stored; delete() evicts", async () => {
  const cache = new SpeechAudioCache(10);
  const v = await cache.get(
    "k",
    async () => ({ provider: "openai" }),
    undefined,
    (x) => x.provider === "elevenlabs",
  );
  assert.deepEqual(v, { provider: "openai" });
  assert.equal(cache.peek("k"), undefined);
  cache.put("z", 1);
  cache.delete("z");
  assert.equal(cache.peek("z"), undefined);
});

test("scheduler: an enqueued clip that errors (interruption) is recovered in order, behind nothing it should precede", async () => {
  const clock = new FakeClock();
  const env = new FakeEnv(clock);
  const failFirst = { done: false };
  const origEnqueue = env.enqueue.bind(env);
  env.enqueue = (p, o) => {
    if (!failFirst.done && !p.device) {
      failFirst.done = true;
      clock.setTimeout(() => o.onError(new Error("interrupted")), 100);
      return;
    }
    origEnqueue(p, o);
  };
  const recovered = [];
  const q = new GaplessSpeechQueue(env, async (text) => ({ text, durationMs: 1000 }), {
    recover: (c, why) => {
      recovered.push([c.index, why]);
      return { text: c.text, durationMs: 500, device: true };
    },
  });
  q.add("first sentence here");
  q.add("second sentence here");
  await clock.run();
  assert.deepEqual(recovered, [[0, "playback"]]);
  assert.equal(env.clips.length, 2);
  assert.ok(q.chunks.every((c) => c.state === "done"));
});
