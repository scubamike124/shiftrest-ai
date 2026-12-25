// Streamed first sound (lever 1 of the 2-3 s voice target) + the timing-panel verdict.
// Everything runs offline on fakes: a fake gateway answer, fake fetch streams, a fake AudioContext,
// fake clocks. No network, no spend. Measured numbers can only come from a phone.
//
//   bun test tests/voice-streaming.test.ts
import { afterEach, beforeAll, describe, expect, mock, test } from "bun:test";

import {
  PCM_DEFAULT_RATE,
  TTS_FORMAT_HEADER,
  classifyUpstreamAudio,
  formatHeaderValue,
  parseFormatHeader,
  sniffAudioBytes,
} from "../src/lib/voice/tts-format";
import { callTtsUpstream, createPcmGate } from "../src/lib/ai/tts-upstream.server";
import { openAudioStream } from "../src/lib/ai/tts-stream.server";
import { LinearResampler, openPcmStream } from "../src/lib/companion/pcm-stream";
import { createAccessTokenCache } from "../src/lib/companion/access-token-cache";
import * as tf from "../src/lib/companion/tts-fetch";
import {
  PASS_TURNS,
  createTimingStore,
  evaluatePass,
  statsOf,
  type TimingStore,
  type VoiceTurn,
} from "../src/lib/companion/voice-timing";

// ── helpers ──────────────────────────────────────────────────────────
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(cond: () => boolean, ms = 1500) {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error("timed out waiting for condition");
    await sleep(5);
  }
}

/** Little-endian int16 bytes of a ramp (sample i = base + i), so every sample is checkable. */
function pcmBytes(n: number, base = 0): Uint8Array {
  const out = new Uint8Array(n * 2);
  const v = new DataView(out.buffer);
  for (let i = 0; i < n; i++) v.setInt16(i * 2, base + i, true);
  return out;
}

function controlled() {
  let c!: ReadableStreamDefaultController<Uint8Array>;
  const state = { cancelled: false, closed: false };
  const body = new ReadableStream<Uint8Array>({
    start(ctl) {
      c = ctl;
    },
    cancel() {
      state.cancelled = true;
    },
  });
  return {
    body,
    state,
    push: (b: Uint8Array) => c.enqueue(b),
    close: () => {
      state.closed = true;
      c.close();
    },
    fail: () => c.error(new Error("network")),
  };
}

// ── tts-format ───────────────────────────────────────────────────────
describe("tts-format: what the gateway really answered", () => {
  const id3 = new Uint8Array([0x49, 0x44, 0x33, 4, 0]);
  const mp3frame = new Uint8Array([0xff, 0xfb, 0x90, 0x00]);
  const riff = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0]);
  // Raw PCM that happens to start with 0xFF 0xE? bytes but is not a valid MP3 frame header.
  const pcmLookalike = new Uint8Array([0xff, 0xef, 0xf0, 0x00]);

  test("header round trip, and nonsense is rejected", () => {
    expect(TTS_FORMAT_HEADER).toBe("x-tts-format");
    expect(parseFormatHeader(formatHeaderValue({ kind: "pcm", rate: 24000 }))).toEqual({
      kind: "pcm",
      rate: 24000,
    });
    expect(parseFormatHeader("pcm")).toEqual({ kind: "pcm", rate: PCM_DEFAULT_RATE });
    expect(parseFormatHeader("mp3")).toEqual({ kind: "mp3" });
    expect(parseFormatHeader(null)).toBeNull();
    expect(parseFormatHeader("pcm;rate=5")).toBeNull();
    expect(parseFormatHeader("flac")).toBeNull();
  });

  test("the client's mirrored header name and rate parsing match this source of truth", () => {
    expect(tf.TTS_FORMAT_HEADER).toBe(TTS_FORMAT_HEADER);
  });

  test("sniffing: ID3 / frame sync = mp3, RIFF = wav, PCM lookalike is not mp3", () => {
    expect(sniffAudioBytes(id3)).toBe("mp3");
    expect(sniffAudioBytes(mp3frame)).toBe("mp3");
    expect(sniffAudioBytes(riff)).toBe("wav");
    expect(sniffAudioBytes(pcmLookalike)).toBe("unknown");
  });

  test("asked for PCM: audio/pcm and a neutral type are PCM; mp3 answers are never PCM", () => {
    const ask = (ct: string | null, b: Uint8Array) =>
      classifyUpstreamAudio({ requested: "pcm", contentType: ct, firstBytes: b });
    expect(ask("audio/pcm", pcmLookalike)).toEqual({ kind: "pcm", rate: 24000 });
    expect(ask("audio/L16;rate=24000", pcmBytes(4))).toEqual({ kind: "pcm", rate: 24000 });
    expect(ask("application/octet-stream", pcmBytes(4))).toEqual({ kind: "pcm", rate: 24000 });
    expect(ask(null, pcmBytes(4))).toEqual({ kind: "pcm", rate: 24000 });
    // The gateway ignored the parameter: mp3 by content type, or by its first bytes.
    expect(ask("audio/mpeg", pcmBytes(4))).toEqual({ kind: "mp3" });
    expect(ask("application/octet-stream", id3)).toEqual({ kind: "mp3" });
    expect(ask("audio/wav", riff)).toEqual({ kind: "wav" });
    expect(ask("audio/ogg", pcmBytes(4))).toEqual({ kind: "other" });
  });

  test("asked for mp3 stays mp3 (the unchanged path), whatever the label", () => {
    expect(
      classifyUpstreamAudio({ requested: "mp3", contentType: null, firstBytes: pcmBytes(4) }),
    ).toEqual({ kind: "mp3" });
  });
});

// ── gateway call: PCM is an offer, refusal falls back silently ───────
describe("tts-upstream: the PCM request never makes a reply fail that worked before", () => {
  const ok = () => new Response("x", { status: 200, headers: { "content-type": "audio/mpeg" } });
  const status = (n: number) => new Response("no", { status: n });

  test("not offered: one mp3 call, as before", async () => {
    const asked: string[] = [];
    const r = await callTtsUpstream({
      wantPcm: false,
      gate: createPcmGate(),
      call: async (f) => (asked.push(f), ok()),
    });
    expect(asked).toEqual(["mp3"]);
    expect(r).toMatchObject({ requested: "mp3", pcmRefused: false });
  });

  test("offered and accepted: one pcm call", async () => {
    const asked: string[] = [];
    const r = await callTtsUpstream({
      wantPcm: true,
      gate: createPcmGate(),
      call: async (f) => (asked.push(f), ok()),
    });
    expect(asked).toEqual(["pcm"]);
    expect(r.requested).toBe("pcm");
  });

  test("a gateway that rejects the format is asked again for mp3 at once, and remembered", async () => {
    const gate = createPcmGate(60_000);
    let t = 1000;
    const asked: string[] = [];
    const call = async (f: "pcm" | "mp3") => {
      asked.push(f);
      return f === "pcm" ? status(400) : ok();
    };
    const r = await callTtsUpstream({ wantPcm: true, gate, now: () => t, call });
    expect(asked).toEqual(["pcm", "mp3"]);
    expect(r).toMatchObject({ requested: "mp3", pcmRefused: true });
    expect(r.upstream.ok).toBe(true);
    // The next turn does not pay for the refused attempt again.
    asked.length = 0;
    await callTtsUpstream({ wantPcm: true, gate, now: () => t, call });
    expect(asked).toEqual(["mp3"]);
    // ... until the memory expires.
    t += 61_000;
    asked.length = 0;
    await callTtsUpstream({ wantPcm: true, gate, now: () => t, call });
    expect(asked).toEqual(["pcm", "mp3"]);
  });

  test("other failures (credits, rate limit, 5xx) are not retried: same error handling as before", async () => {
    for (const code of [402, 429, 500, 503]) {
      const asked: string[] = [];
      const r = await callTtsUpstream({
        wantPcm: true,
        gate: createPcmGate(),
        call: async (f) => (asked.push(f), status(code)),
      });
      expect(asked).toEqual(["pcm"]);
      expect(r.upstream.status).toBe(code);
    }
  });

  test("openAudioStream shows the first chunk to the observer before relaying it", async () => {
    const seen: number[] = [];
    const up = new Response(new Blob([new Uint8Array([1, 2, 3, 4])]).stream(), {
      headers: { "content-type": "audio/pcm" },
    });
    const s = await openAudioStream(up, (b) => seen.push(b.byteLength));
    expect(seen).toEqual([4]);
    const read = await s!.getReader().read();
    expect(read.value?.byteLength).toBe(4);
  });
});

// ── progressive PCM reader ──────────────────────────────────────────
describe("pcm-stream: playable before the stream ends", () => {
  test("the head is released after ~250 ms of audio, while the stream is still open", async () => {
    const c = controlled();
    const opening = openPcmStream(c.body, { rate: 24000 });
    c.push(pcmBytes(2000)); // 83 ms: not enough
    let opened = false;
    void opening.then(() => (opened = true));
    await sleep(30);
    expect(opened).toBe(false);
    c.push(pcmBytes(4500, 2000)); // now 6500 samples = 271 ms >= 250 ms
    const stream = await opening;
    expect(stream).not.toBeNull();
    expect(c.state.closed).toBe(false); // the clip is still being downloaded
    const cur = stream!.cursor();
    const head = await cur.next();
    expect(head!.length).toBe(6500);
    expect(head![0]).toBeCloseTo(0);
    expect(head![6499]).toBeCloseTo(6499 / 32768, 6);
  });

  test("bytes split anywhere (odd boundaries) decode to the same samples", async () => {
    const all = pcmBytes(9000);
    const c = controlled();
    const opening = openPcmStream(c.body, { rate: 24000, prebufferMs: 100, segmentMs: 50 });
    // 3-byte and 7-byte pieces: every sample straddles a chunk boundary some of the time.
    for (let i = 0; i < all.length; ) {
      const n = i % 2 ? 3 : 7;
      c.push(all.slice(i, i + n));
      i += n;
    }
    c.close();
    const stream = (await opening)!;
    const segs = (await stream.whenComplete())!;
    const flat = new Float32Array(segs.reduce((n, s) => n + s.length, 0));
    let at = 0;
    for (const s of segs) {
      flat.set(s, at);
      at += s.length;
    }
    expect(flat.length).toBe(9000);
    for (const i of [0, 1, 2, 4095, 4096, 8999]) expect(flat[i]).toBeCloseTo(i / 32768, 6);
  });

  test("two readers (a request joined by two chunks) both get every segment", async () => {
    const c = controlled();
    const opening = openPcmStream(c.body, { rate: 24000, prebufferMs: 10, segmentMs: 10 });
    c.push(pcmBytes(1000));
    const stream = (await opening)!;
    const a = stream.cursor();
    const b = stream.cursor();
    c.push(pcmBytes(1000, 1000));
    c.close();
    const drain = async (cur: { next(): Promise<Float32Array | null> }) => {
      let n = 0;
      for (;;) {
        const s = await cur.next();
        if (!s) return n;
        n += s.length;
      }
    };
    expect(await drain(a)).toBe(2000);
    expect(await drain(b)).toBe(2000);
  });

  test("an empty body and a stalled body give null instead of hanging", async () => {
    const e = controlled();
    const p1 = openPcmStream(e.body, { rate: 24000 });
    e.close();
    expect(await p1).toBeNull();
    const s = controlled();
    expect(await openPcmStream(s.body, { rate: 24000, stallMs: 40 })).toBeNull();
    expect(s.state.cancelled).toBe(true); // the network reader is released
  });

  test("a stream that dies part-way keeps what arrived but is not 'complete' (never cached)", async () => {
    const c = controlled();
    const opening = openPcmStream(c.body, { rate: 24000, prebufferMs: 10, segmentMs: 10 });
    c.push(pcmBytes(2000));
    const stream = (await opening)!;
    c.fail();
    const cur = stream.cursor();
    let n = 0;
    for (;;) {
      const s = await cur.next();
      if (!s) break;
      n += s.length;
    }
    expect(n).toBe(2000);
    expect(await stream.whenComplete()).toBeNull();
    expect(stream.stats().truncated).toBe(true);
  });

  test("cancel() (barge-in) releases the reader and ends every cursor", async () => {
    const c = controlled();
    const opening = openPcmStream(c.body, { rate: 24000, prebufferMs: 10 });
    c.push(pcmBytes(1000));
    const stream = (await opening)!;
    const cur = stream.cursor();
    await cur.next();
    const pending = cur.next();
    stream.cancel();
    expect(await pending).toBeNull();
    expect(c.state.cancelled).toBe(true);
    expect(await stream.whenComplete()).toBeNull();
  });

  test("an already-aborted signal opens nothing", async () => {
    const c = controlled();
    const ac = new AbortController();
    ac.abort();
    expect(await openPcmStream(c.body, { rate: 24000, signal: ac.signal })).toBeNull();
    expect(c.state.cancelled).toBe(true);
  });
});

describe("pcm-stream: resampler continuity", () => {
  const ramp = (n: number, from = 0) =>
    Float32Array.from({ length: n }, (_, i) => (from + i) / 1000);
  const concat = (parts: Float32Array[]) => {
    const out = new Float32Array(parts.reduce((n, p) => n + p.length, 0));
    let at = 0;
    for (const p of parts) {
      out.set(p, at);
      at += p.length;
    }
    return out;
  };

  test("equal rates pass straight through", () => {
    const r = new LinearResampler(24000, 24000);
    const x = ramp(10);
    expect(r.process(x)).toBe(x);
  });

  test("splitting the input anywhere gives the same output as one pass (no seam at segment boundaries)", () => {
    const input = ramp(1000);
    for (const [from, to] of [
      [24000, 48000],
      [24000, 44100],
    ] as const) {
      const whole = new LinearResampler(from, to).process(input);
      for (const cuts of [[333], [1, 2, 3, 500], [999], [100, 100, 100, 100, 100]]) {
        const r = new LinearResampler(from, to);
        const parts: Float32Array[] = [];
        let prev = 0;
        for (const c of [
          ...cuts.map((x, i) => cuts.slice(0, i + 1).reduce((a, b) => a + b, 0)),
          1000,
        ]) {
          if (c > prev) parts.push(r.process(input.subarray(prev, c)));
          prev = Math.max(prev, c);
        }
        const split = concat(parts);
        expect(Math.abs(split.length - whole.length)).toBeLessThanOrEqual(1);
        const n = Math.min(split.length, whole.length);
        for (let i = 0; i < n; i++) expect(split[i]).toBeCloseTo(whole[i], 5);
      }
    }
  });

  test("duration is preserved (24 kHz -> 44.1 kHz and 48 kHz)", () => {
    const x = ramp(24000); // one second
    expect(new LinearResampler(24000, 48000).process(x).length).toBeGreaterThanOrEqual(47998);
    expect(new LinearResampler(24000, 44100).process(x).length).toBeGreaterThanOrEqual(44098);
    expect(new LinearResampler(24000, 44100).process(x).length).toBeLessThanOrEqual(44101);
  });
});

// ── token cache ──────────────────────────────────────────────────────
describe("access token cache", () => {
  test("served from memory while valid for more than a minute; refetched near expiry or when unknown", async () => {
    let t = 1_000_000;
    let calls = 0;
    let session: { access_token: string; expires_at?: number } | null = {
      access_token: "A",
      expires_at: (t + 10 * 60_000) / 1000,
    };
    const cache = createAccessTokenCache({
      now: () => t,
      getSession: async () => (calls++, session),
    });
    expect(cache.isWarm()).toBe(false);
    expect(await cache.get()).toBe("A");
    expect(calls).toBe(1);
    expect(cache.isWarm()).toBe(true);
    expect(await cache.get()).toBe("A");
    expect(calls).toBe(1); // no storage read
    // Near expiry: the real getSession() (which refreshes) is asked again.
    t += 9.5 * 60_000;
    session = { access_token: "B", expires_at: (t + 60 * 60_000) / 1000 };
    expect(cache.isWarm()).toBe(false);
    expect(await cache.get()).toBe("B");
    expect(calls).toBe(2);
    // Sign-out / refresh events from the auth listener replace or clear it at once.
    cache.set(null);
    session = null;
    expect(await cache.get()).toBeNull();
    expect(calls).toBe(3);
  });

  test("a token with no known expiry is never cached", async () => {
    let calls = 0;
    const cache = createAccessTokenCache({
      getSession: async () => (calls++, { access_token: "t" }),
    });
    await cache.get();
    await cache.get();
    expect(calls).toBe(2);
  });
});

// ── TTS fetch chain: the offer and the fallbacks ────────────────────
describe("tts-fetch: PCM offer, PCM answer, anything else is the old path", () => {
  const base = {
    text: "Hello there",
    mode: "normal",
    token: "tok",
    preferred: "openai" as const,
    voices: { openai: "sage" },
    isOnline: () => true,
  };
  const mp3 = () =>
    new Response(new Blob([new Uint8Array(400).fill(7)]), {
      status: 200,
      headers: { "content-type": "audio/mpeg", "x-tts-format": "mp3" },
    });

  afterEach(() => tf.resetTtsProviderHealth());

  test("offers PCM only when asked to AND able to open it; sends nothing extra otherwise", async () => {
    const bodies: Array<Record<string, unknown>> = [];
    const f = (async (_u: string, init: RequestInit) => {
      bodies.push(JSON.parse(String(init.body)));
      return mp3();
    }) as unknown as typeof fetch;
    await tf.fetchSpeechAudio({ ...base, fetchImpl: f });
    await tf.fetchSpeechAudio({ ...base, fetchImpl: f, streamPcm: true }); // no opener
    await tf.fetchSpeechAudio({
      ...base,
      fetchImpl: f,
      streamPcm: true,
      openPcm: async () => null,
    });
    expect(bodies[0].format).toBeUndefined();
    expect(bodies[1].format).toBeUndefined();
    expect(bodies[2].format).toBe("pcm");
  });

  test("an mp3 answer to a PCM offer takes the whole-clip path (silent fallback)", async () => {
    let opened = 0;
    const r = await tf.fetchSpeechAudio({
      ...base,
      fetchImpl: (async () => mp3()) as unknown as typeof fetch,
      streamPcm: true,
      openPcm: async () => (opened++, null),
    });
    expect(r.ok && r.path).toBe("mp3_clip");
    expect(r.ok && r.blob?.size).toBe(400);
    expect(opened).toBe(0);
  });

  test("a PCM answer is handed to the stream opener with its rate; the head is the result", async () => {
    const c = controlled();
    let seen: { rate: number } | null = null;
    const p = tf.fetchSpeechAudio({
      ...base,
      fetchImpl: (async () =>
        new Response(c.body, {
          status: 200,
          headers: { "content-type": "audio/pcm", "x-tts-format": "pcm;rate=24000" },
        })) as unknown as typeof fetch,
      streamPcm: true,
      openPcm: async (body, o) => {
        seen = { rate: o.rate };
        return openPcmStream(body, { ...o, prebufferMs: 10 });
      },
    });
    // Headers are in but the body has not started: no result yet. The head makes it playable.
    let resolved = false;
    void p.then(() => (resolved = true));
    await sleep(30);
    expect(resolved).toBe(false);
    c.push(pcmBytes(1000));
    const r = await p;
    expect(c.state.closed).toBe(false); // the clip itself is still downloading
    expect(seen).toEqual({ rate: 24000 });
    expect(r.ok && r.path).toBe("pcm_stream");
    expect(r.ok && r.blob).toBeNull();
    if (r.ok) r.stream?.cancel();
  });

  test("a PCM answer nobody asked for is refused honestly (no guessing at the bytes)", async () => {
    const r = await tf.fetchSpeechAudio({
      ...base,
      fetchImpl: (async () =>
        new Response(new Blob([pcmBytes(500)]), {
          status: 200,
          headers: { "content-type": "audio/pcm", "x-tts-format": "pcm;rate=24000" },
        })) as unknown as typeof fetch,
    });
    expect(r).toMatchObject({ ok: false, reason: "empty" });
  });

  test("ElevenLabs is never offered PCM", async () => {
    const bodies: Array<Record<string, unknown>> = [];
    await tf.fetchSpeechAudio({
      ...base,
      preferred: "elevenlabs",
      voices: { elevenlabs: "v", openai: "sage" },
      fetchImpl: (async (url: string, init: RequestInit) => {
        if (url.includes("elevenlabs")) bodies.push(JSON.parse(String(init.body)));
        return mp3();
      }) as unknown as typeof fetch,
      streamPcm: true,
      openPcm: async () => null,
    });
    expect(bodies[0].format).toBeUndefined();
  });

  test("onResponse reports the answer (headers in) before the body is read", async () => {
    const order: string[] = [];
    const r = await tf.fetchSpeechAudio({
      ...base,
      fetchImpl: (async () => mp3()) as unknown as typeof fetch,
      onResponse: (i) => order.push(`${i.provider}:${i.status}:${i.headers.get("x-tts-format")}`),
    });
    expect(r.ok).toBe(true);
    expect(order).toEqual(["openai:200:mp3"]);
    // A throwing observer never breaks the reply.
    const r2 = await tf.fetchSpeechAudio({
      ...base,
      fetchImpl: (async () => mp3()) as unknown as typeof fetch,
      onResponse: () => {
        throw new Error("boom");
      },
    });
    expect(r2.ok).toBe(true);
  });

  test("a barge-in during the head wait cancels the stream and reports no audio", async () => {
    const ac = new AbortController();
    const c = controlled();
    const p = tf.fetchSpeechAudio({
      ...base,
      signal: ac.signal,
      fetchImpl: (async () =>
        new Response(c.body, {
          status: 200,
          headers: { "content-type": "audio/pcm", "x-tts-format": "pcm;rate=24000" },
        })) as unknown as typeof fetch,
      streamPcm: true,
      openPcm: (body, o) => openPcmStream(body, o),
    });
    await sleep(20);
    ac.abort();
    const r = await p;
    expect(r.ok).toBe(false);
    expect(c.state.cancelled).toBe(true);
  });
});

// ── timing panel verdict ────────────────────────────────────────────
describe("evaluatePass: the owner's acceptance line", () => {
  function clock() {
    let t = 0;
    return { now: () => t, adv: (d: number) => (t += d) };
  }
  /** One full turn whose speech_end -> first sound is `total` ms. */
  function turn(
    s: TimingStore,
    c: ReturnType<typeof clock>,
    total: number,
    o: { kind?: "hands_free" | "tap" | "typed"; lateCue?: boolean; noSound?: boolean } = {},
  ) {
    const kind = o.kind ?? "hands_free";
    s.beginTurn(kind, c.now());
    c.adv(Math.min(1500, total / 2));
    s.mark("recorder_stopped", c.now());
    s.mark("stt_request_start", c.now());
    s.mark("stt_response", c.now());
    s.mark("ai_request_start", c.now());
    s.mark("ai_first_token", c.now());
    if (o.lateCue) s.annotate({ lateCue: true });
    if (o.noSound) {
      c.adv(500);
      return;
    }
    const used = Math.min(1500, total / 2);
    c.adv(total - used);
    s.mark("playback_start", c.now());
    c.adv(100);
  }
  const mk = () => {
    const c = clock();
    return { c, s: createTimingStore({ now: c.now, capacity: 40 }) };
  };

  test("collecting until 10 warm hands-free turns exist (the first turn of the visit never counts)", () => {
    const { c, s } = mk();
    turn(s, c, 2500); // first of session
    for (let i = 0; i < 9; i++) turn(s, c, 2500);
    const r = evaluatePass(s.turns());
    expect(r.status).toBe("collecting");
    expect(r.n).toBe(9);
    turn(s, c, 2500);
    expect(evaluatePass(s.turns())).toMatchObject({ status: "pass", n: PASS_TURNS, median: 2500 });
  });

  test("PASS needs median <= 3 s AND p90 <= 4 s", () => {
    const { c, s } = mk();
    turn(s, c, 2000); // first of session (ignored)
    // 9 fast turns + one slow one: median fine, p90 fine at exactly 4 s?
    for (let i = 0; i < 9; i++) turn(s, c, 2800);
    turn(s, c, 4000);
    const ok = evaluatePass(s.turns());
    expect(ok.status).toBe("pass");
    expect(ok.p90).toBeLessThanOrEqual(4000);
    // Two slow turns push the p90 over while the median is still fine.
    const b = mk();
    turn(b.s, b.c, 2000);
    for (let i = 0; i < 8; i++) turn(b.s, b.c, 2800);
    turn(b.s, b.c, 5500);
    turn(b.s, b.c, 5500);
    const bad = evaluatePass(b.s.turns());
    expect(bad.status).toBe("fail");
    expect(bad.median).toBeLessThanOrEqual(3000);
    expect(bad.reasons.join(" ")).toMatch(/p90/);
  });

  test("a median over 3 s fails even when nothing is extreme", () => {
    const { c, s } = mk();
    turn(s, c, 2000);
    for (let i = 0; i < 10; i++) turn(s, c, 3300);
    const r = evaluatePass(s.turns());
    expect(r.status).toBe("fail");
    expect(r.reasons.join(" ")).toMatch(/median/);
  });

  test("a late-cue turn is a FAIL however fast its sound was, and fails early", () => {
    const { c, s } = mk();
    turn(s, c, 2000);
    for (let i = 0; i < 4; i++) turn(s, c, 1800);
    turn(s, c, 1800, { lateCue: true });
    const early = evaluatePass(s.turns());
    expect(early.status).toBe("fail"); // not even 10 turns yet
    expect(early.lateCues).toBe(1);
    for (let i = 0; i < 5; i++) turn(s, c, 1800);
    expect(evaluatePass(s.turns())).toMatchObject({ status: "fail", lateCues: 1 });
    // It leaves the window after 10 newer clean turns.
    for (let i = 0; i < 5; i++) turn(s, c, 1800);
    expect(evaluatePass(s.turns())).toMatchObject({ status: "pass", lateCues: 0 });
  });

  test("a turn that never produced a sound fails the run; the newest open turn is not judged yet", () => {
    const { c, s } = mk();
    turn(s, c, 2000);
    for (let i = 0; i < 3; i++) turn(s, c, 2000);
    turn(s, c, 0, { noSound: true });
    for (let i = 0; i < 6; i++) turn(s, c, 2000);
    expect(evaluatePass(s.turns())).toMatchObject({ status: "fail", noSound: 1 });
    const fresh = mk();
    turn(fresh.s, fresh.c, 2000);
    for (let i = 0; i < 10; i++) turn(fresh.s, fresh.c, 2000);
    turn(fresh.s, fresh.c, 0, { noSound: true }); // in progress right now
    expect(evaluatePass(fresh.s.turns()).status).toBe("pass");
  });

  test("a tap or typed turn ends the consecutive hands-free run", () => {
    const { c, s } = mk();
    turn(s, c, 2000);
    for (let i = 0; i < 12; i++) turn(s, c, 2000);
    turn(s, c, 2000, { kind: "tap" });
    for (let i = 0; i < 4; i++) turn(s, c, 2000);
    const r = evaluatePass(s.turns());
    expect(r.status).toBe("collecting");
    expect(r.n).toBe(4);
  });

  test("p90 sits next to p95 in the stage stats", () => {
    const { c, s } = mk();
    for (let i = 0; i < 6; i++) turn(s, c, 2000 + i * 400);
    const st = statsOf(s.turns() as VoiceTurn[]).time_to_first_sound!;
    expect(st.p50).toBeLessThanOrEqual(st.p90);
    expect(st.p90).toBeLessThanOrEqual(st.p95);
  });

  test("reply-audio facts are recorded once, only for the reply to the open turn", () => {
    const { c, s } = mk();
    s.beginTurn("hands_free", c.now());
    s.annotate({ ttsPath: "mp3_clip", outputLatencyMs: 9 }); // no first word yet: ignored
    expect(s.turns()[0].ttsPath).toBeUndefined();
    s.mark("ai_first_token", c.now());
    s.annotate({ ttsPath: "pcm_stream", outputLatencyMs: 12.4 });
    s.annotate({ ttsPath: "mp3_clip", outputLatencyMs: 99 }); // first one wins
    expect(s.turns()[0]).toMatchObject({ ttsPath: "pcm_stream", outputLatencyMs: 12 });
  });
});

// ═══ the real speak.ts on a fake AudioContext + fake gateway answers ═══════════════════════
const T0 = performance.now();
const clockNow = () => (performance.now() - T0) / 1000;

type FakeSource = {
  buffer: { duration: number; frames?: number } | null;
  startedAt: number | null;
  stopped: boolean;
  onended: (() => void) | null;
  endAt?: number;
  ended?: boolean;
};
const sources: FakeSource[] = [];

class FakeGain {
  gain = { value: 1 };
  connect() {}
  disconnect() {}
}
class FakeCtx {
  onstatechange: (() => void) | null = null;
  sampleRate = 48000;
  outputLatency = 0.0123;
  destination = {};
  state = "running";
  get currentTime() {
    return clockNow();
  }
  resume() {
    return Promise.resolve();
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
    const data = new Float32Array(frames);
    return { duration: frames / sr, frames, getChannelData: () => data };
  }
  createBufferSource() {
    const s: FakeSource = { buffer: null, startedAt: null, stopped: false, onended: null };
    sources.push(s);
    return {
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
      connect() {},
      disconnect() {},
      start(when?: number) {
        s.startedAt = when ?? clockNow();
        s.endAt = s.startedAt + (s.buffer?.duration ?? 0);
      },
      stop() {
        s.stopped = true;
      },
    };
  }
  decodeAudioData(ab: ArrayBuffer) {
    // The fake "mp3": JSON {dur}. A cached WAV (what a finished PCM stream is stored as): by size.
    const u8 = new Uint8Array(ab);
    if (u8[0] === 0x52 && u8[1] === 0x49)
      return Promise.resolve({ duration: (u8.length - 44) / 2 / 24000 });
    return Promise.resolve({
      duration: (JSON.parse(new TextDecoder().decode(ab)) as { dur: number }).dur,
    });
  }
}

class FakeAudio {
  src = "";
  volume = 1;
  preload = "";
  onended: (() => void) | null = null;
  onerror: (() => void) | null = null;
  setAttribute() {}
  pause() {}
  play() {
    if (!this.src.startsWith("data:")) setTimeout(() => this.onended?.(), 20);
    return Promise.resolve();
  }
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
const events: Array<{ type: string; at: number }> = [];

mock.module("../src/integrations/supabase/client", () => ({
  supabase: { auth: { getSession: async () => ({ data: { session: { access_token: "t" } } }) } },
}));
mock.module("../src/lib/ai/consent-client", () => ({
  aiFetchBackground: (input: RequestInfo | URL, init?: RequestInit) =>
    globalThis.fetch(input, init),
}));

type Answer = "pcm" | "mp3" | "pcm_header_but_mp3_bytes";
let answer: Answer = "pcm";
let pcm = controlled();
const requests: Array<{ body: Record<string, unknown>; at: number }> = [];

function fakeFetch(_url: string, init: { body: string; signal?: AbortSignal }) {
  const body = JSON.parse(init.body) as Record<string, unknown>;
  requests.push({ body, at: clockNow() });
  if (answer === "pcm" && body.format === "pcm") {
    return Promise.resolve(
      new Response(pcm.body, {
        status: 200,
        headers: {
          "content-type": "audio/pcm",
          "x-tts-format": "pcm;rate=24000",
          "server-timing": "prepare;dur=120, upstream;dur=410",
        },
      }),
    );
  }
  // A gateway that did not deliver PCM (or the old route): a whole mp3 clip, labelled mp3.
  return Promise.resolve(
    new Response(new Blob([JSON.stringify({ dur: 0.3, pad: "x".repeat(300) })]), {
      status: 200,
      headers: { "content-type": "audio/mpeg", "x-tts-format": "mp3" },
    }),
  );
}

let speak: typeof import("../src/lib/companion/speak").speak;
let stopSpeaking: typeof import("../src/lib/companion/speak").stopSpeaking;
let timing: typeof import("../src/lib/companion/voice-timing").voiceTiming;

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
    w.addEventListener(type, (e) =>
      events.push({ type: `${type}:${(e as CustomEvent).detail?.status ?? ""}`, at: clockNow() }),
    );
  }
  setInterval(() => {
    for (const src of sources) {
      if (src.startedAt === null || src.stopped || src.ended || src.endAt === undefined) continue;
      if (clockNow() >= src.endAt) {
        src.ended = true;
        src.onended?.();
      }
    }
  }, 10);
  g.SpeechSynthesisUtterance = class {
    constructor(public text: string) {}
  };
  // Streaming is off by default; these tests are about the build that turns it on.
  process.env.VITE_COMPANION_TTS_STREAM = "on";
  const mod = await import("../src/lib/companion/speak");
  ({ speak, stopSpeaking } = mod);
  timing = (await import("../src/lib/companion/voice-timing")).voiceTiming;
});

afterEach(() => {
  stopSpeaking();
  sources.length = 0;
  requests.length = 0;
  events.length = 0;
  answer = "pcm";
  pcm = controlled();
  tf.resetTtsProviderHealth();
  timing.clear();
});

function openReplyTurn() {
  timing.beginTurn("hands_free");
  timing.mark("ai_request_start");
  timing.mark("ai_first_token");
}

describe("speak.ts: the first sound starts before the clip has finished downloading", () => {
  test("PCM: playback starts on the head while the rest is still coming, then continues gaplessly", async () => {
    openReplyTurn();
    const done = speak("Good morning, how did you sleep?", { preChunked: true });
    await until(() => requests.length === 1);
    expect(requests[0].body.format).toBe("pcm"); // the offer
    // 0.30 s of audio (24 kHz) arrives; the clip is NOT finished.
    pcm.push(pcmBytes(7200));
    const head = () =>
      sources.find(
        (s) => Math.abs((s.buffer?.duration ?? 0) - 0.3) < 0.001 && s.startedAt !== null,
      );
    await until(() => head() !== undefined);
    expect(pcm.state.closed).toBe(false);
    const firstStartedBeforeEnd = head()!.startedAt!;
    // The page marked a first sound (and the reply path) while the stream was still open.
    await until(() => timing.turns()[0]?.marks.playback_start !== undefined);
    const open = timing.turns()[0];
    expect(open.marks.tts_response_headers).toBeDefined();
    expect(open.marks.tts_first_audio_byte).toBeDefined();
    expect(open.marks.playback_start).toBeDefined();
    expect(open.ttsPath).toBe("pcm_stream");
    expect(open.outputLatencyMs).toBe(12);
    expect(open.server?.tts).toEqual({ prepare: 120, upstream: 410, usage: undefined });
    expect(pcm.state.closed).toBe(false);
    // The rest arrives later, in pieces; the clip is then finished.
    await sleep(60);
    pcm.push(pcmBytes(12000, 7200));
    await sleep(40);
    pcm.push(pcmBytes(4800, 19200));
    pcm.close();
    await done;
    // 24000 samples = 1.0 s of audio, resampled to the 48 kHz context.
    // (The 40 ms output-device warm-up buffer of the very first playback is not part of the reply.)
    const reply = sources.filter((s) => Math.abs((s.buffer?.duration ?? 0) - 0.04) > 1e-9);
    const total = reply.reduce((n, s) => n + (s.buffer?.duration ?? 0), 0);
    expect(total).toBeGreaterThan(0.999);
    expect(total).toBeLessThan(1.001);
    // Every later piece starts exactly where the previous one ends (no gap, no overlap) unless the
    // network was slower than the audio (then it is counted as a gap, which we did not cause here).
    const started = reply.filter((s) => s.startedAt !== null);
    expect(started.length).toBeGreaterThan(1);
    expect(started[0].startedAt).toBe(firstStartedBeforeEnd);
    for (let i = 1; i < started.length; i++) {
      expect(started[i].startedAt!).toBeGreaterThanOrEqual(started[i - 1].endAt! - 1e-9);
    }
    expect(events.some((e) => e.type === "companion:voice-status:ended")).toBe(true);
    expect(timing.ttsCounters().streamed).toBe(1);
  });

  test("the same turn with the OLD path: the sound cannot start before the whole clip is in", async () => {
    // Control: an mp3 answer (the fallback). First sound only after the whole clip arrived.
    answer = "mp3";
    openReplyTurn();
    const done = speak("Good evening, ready to wind down?", { preChunked: true });
    await done;
    expect(requests[0].body.format).toBe("pcm"); // still offered ...
    const t = timing.turns()[0];
    expect(t.ttsPath).toBe("mp3_clip"); // ... but the answer was a whole clip
    expect(timing.ttsCounters()).toMatchObject({ streamed: 0, wholeClip: 1 });
    expect(sources.filter((s) => s.startedAt !== null).length).toBe(1);
    expect(t.marks.playback_start!).toBeGreaterThanOrEqual(t.marks.tts_first_audio_byte!);
  });

  test("a repeat of a streamed sentence is served from the cache (no second request)", async () => {
    const run = async () => {
      const done = speak("See you tonight.", { preChunked: true });
      return done;
    };
    pcm.push(pcmBytes(12000));
    pcm.close();
    await run();
    expect(requests.length).toBe(1);
    await sleep(20);
    await run();
    expect(requests.length).toBe(1);
  });

  test("barge-in while streaming silences the clip and releases the network", async () => {
    const done = speak("A long sentence that is still being spoken.", { preChunked: true });
    await until(() => requests.length === 1);
    pcm.push(pcmBytes(9600));
    await until(() => sources.some((s) => Math.abs((s.buffer?.duration ?? 0) - 0.4) < 0.001));
    stopSpeaking();
    await done;
    expect(pcm.state.cancelled).toBe(true);
    expect(sources.every((s) => s.stopped || s.ended)).toBe(true);
    // Nothing more is scheduled after the barge-in, even if the network sends more.
    const n = sources.length;
    try {
      pcm.push(pcmBytes(9600, 9600));
    } catch {
      /* the stream is closed: fine */
    }
    await sleep(50);
    expect(sources.length).toBe(n);
  });

  test("a stream that dies after the head keeps what played and still finishes the turn", async () => {
    const done = speak("Almost there.", { preChunked: true });
    await until(() => requests.length === 1);
    pcm.push(pcmBytes(8000));
    await until(() =>
      sources.some((s) => Math.abs((s.buffer?.duration ?? 0) - 8000 / 24000) < 0.001),
    );
    pcm.fail();
    await done;
    expect(events.some((e) => e.type === "companion:voice-status:ended")).toBe(true);
    expect(events.some((e) => e.type === "companion:voice-status:failed")).toBe(false);
  });
});

describe("source-level guards", () => {
  test("the timing panel shows p90, the pass line, the build id and the TTS path", async () => {
    const fs = await import("node:fs");
    const src = fs.readFileSync(
      new URL("../src/components/companion/VoiceTimingReadout.tsx", import.meta.url),
      "utf8",
    );
    expect(src).toMatch(/p90/);
    expect(src).toMatch(/evaluatePass/);
    expect(src).toMatch(/BUILD_COMMIT/);
    expect(src).toMatch(/voice-timing-pass/);
    expect(src).toMatch(/Srv/);
  });
});
