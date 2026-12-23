// Progressive raw-PCM reader + resampler for the Companion's first-sound path.
//
// Why: the page used to wait for the WHOLE mp3 clip of a sentence (`resp.blob()`) before it could
// decode and play it. Raw PCM (24 kHz, signed 16-bit little-endian, mono) needs no decoder, so the
// first ~250 ms can be scheduled on the AudioContext as soon as it arrives while the rest of the
// sentence is still being generated and downloaded. MediaSource is deliberately NOT used (it is not
// available in iPhone WKWebView before iOS 17.1); plain AudioBufferSourceNodes on the shared
// AudioContext work everywhere the existing gapless path already works.
//
// Pure + dependency-free (web-standard ReadableStream only), so plain `bun` / `node` tests load it.
//
// Safety:
//   * a single source can have several consumers (cursors), so a request joined by two chunks of
//     the same turn, or a later cache write, never fights over one reader;
//   * a stream that stalls (no bytes for `stallMs`) ends as "truncated", never hangs the reply;
//   * cancel() (barge-in) releases the network reader at once;
//   * a stream that failed part-way is never reported as complete, so it is never cached.

export const PCM_PREBUFFER_MS = 250;
export const PCM_SEGMENT_MS = 120;
export const PCM_STALL_MS = 8000;

export type PcmStreamOptions = {
  /** Sample rate of the incoming PCM (24000 for OpenAI). */
  rate: number;
  /** Audio to collect before the first segment is released (the head). */
  prebufferMs?: number;
  /** Later segments are at least this long (fewer, larger AudioBuffers) except the last one. */
  segmentMs?: number;
  /** No bytes for this long = the stream is over (the head wait gives up, later reads truncate). */
  stallMs?: number;
  /** Aborts the read (barge-in / new turn). */
  signal?: AbortSignal;
};

export type PcmCursor = {
  /** The next segment of mono Float32 samples at `rate`, or null when the stream is over. */
  next(): Promise<Float32Array | null>;
};

export type PcmStream = {
  /** Source sample rate. */
  readonly rate: number;
  /** An independent reader of every segment from the start. */
  cursor(): PcmCursor;
  /** Stops reading and releases the network stream. Idempotent. */
  cancel(): void;
  /** Every segment once the stream finished normally; null when cancelled, failed or empty. */
  whenComplete(): Promise<Float32Array[] | null>;
  /** Bytes read so far and how it ended (for the timing panel and tests). */
  stats(): { bytes: number; segments: number; done: boolean; truncated: boolean };
};

const toFloat = (lo: number, hi: number): number => ((((hi << 8) | lo) << 16) >> 16) / 32768;

/**
 * Starts reading `body` and resolves as soon as the head (≥ prebuffer of audio) is available, or
 * null when the stream is empty / stalls / is cancelled before any audio arrived.
 */
export async function openPcmStream(
  body: ReadableStream<Uint8Array>,
  o: PcmStreamOptions,
): Promise<PcmStream | null> {
  const rate = o.rate;
  const preSamples = Math.max(1, Math.round((rate * (o.prebufferMs ?? PCM_PREBUFFER_MS)) / 1000));
  const segSamples = Math.max(1, Math.round((rate * (o.segmentMs ?? PCM_SEGMENT_MS)) / 1000));
  const stallMs = o.stallMs ?? PCM_STALL_MS;

  const reader = body.getReader();
  const segments: Float32Array[] = [];
  let pending: Float32Array[] = [];
  let pendingSamples = 0;
  let carry = -1; // an odd trailing byte waits for its partner in the next chunk
  let bytes = 0;
  let done = false;
  let failed = false;
  let cancelled = false;
  let waiters: Array<() => void> = [];
  let resolveComplete!: (v: Float32Array[] | null) => void;
  const complete = new Promise<Float32Array[] | null>((r) => (resolveComplete = r));

  const wake = () => {
    const w = waiters;
    waiters = [];
    for (const f of w) f();
  };
  /** Resolves true on a change, false after `ms` without one. */
  const changed = (ms: number) =>
    new Promise<boolean>((resolve) => {
      const t = setTimeout(() => {
        waiters = waiters.filter((w) => w !== onWake);
        resolve(false);
      }, ms);
      const onWake = () => {
        clearTimeout(t);
        resolve(true);
      };
      waiters.push(onWake);
    });

  const flush = () => {
    if (pendingSamples === 0) return;
    const seg = new Float32Array(pendingSamples);
    let at = 0;
    for (const p of pending) {
      seg.set(p, at);
      at += p.length;
    }
    pending = [];
    pendingSamples = 0;
    segments.push(seg);
  };

  const ingest = (chunk: Uint8Array): Float32Array => {
    const n = chunk.length;
    const out = new Float32Array((n + (carry >= 0 ? 1 : 0)) >> 1);
    let o2 = 0;
    let i = 0;
    if (carry >= 0 && n > 0) {
      out[o2++] = toFloat(carry, chunk[0]);
      carry = -1;
      i = 1;
    }
    for (; i + 1 < n; i += 2) out[o2++] = toFloat(chunk[i], chunk[i + 1]);
    if (i < n) carry = chunk[i];
    return o2 === out.length ? out : out.subarray(0, o2);
  };

  const finish = () => {
    if (done) return;
    flush();
    done = true;
    resolveComplete(failed || cancelled || segments.length === 0 ? null : segments.slice());
    wake();
  };

  const cancel = () => {
    if (cancelled) return;
    cancelled = true;
    void reader.cancel().catch(() => undefined);
    finish();
  };
  if (o.signal?.aborted) cancel();
  else o.signal?.addEventListener("abort", cancel, { once: true });

  void (async () => {
    try {
      while (!cancelled) {
        const r = await reader.read();
        if (r.done) break;
        if (!r.value || r.value.byteLength === 0) continue;
        bytes += r.value.byteLength;
        const f = ingest(r.value);
        if (f.length === 0) continue;
        pending.push(f);
        pendingSamples += f.length;
        if (pendingSamples >= (segments.length === 0 ? preSamples : segSamples)) flush();
        wake();
      }
    } catch {
      failed = true; // network error / abort mid-stream
    }
    o.signal?.removeEventListener("abort", cancel);
    finish();
  })();

  // The head: the first segment (or the whole stream when it is shorter than the prebuffer).
  while (segments.length === 0 && !done) {
    const moved = await changed(stallMs);
    if (!moved) {
      cancel(); // no audio at all for stallMs
      return null;
    }
  }
  if (segments.length === 0) return null;

  const stream: PcmStream = {
    rate,
    cursor() {
      let idx = 0;
      return {
        async next() {
          for (;;) {
            if (idx < segments.length) return segments[idx++];
            if (done) return null;
            const moved = await changed(stallMs);
            if (!moved && !done && idx >= segments.length) {
              failed = true; // truncated: what played is kept, but it is not a complete clip
              cancel();
              return null;
            }
          }
        },
      };
    },
    cancel,
    whenComplete: () => complete,
    stats: () => ({ bytes, segments: segments.length, done, truncated: failed || cancelled }),
  };
  return stream;
}

/**
 * Streaming linear resampler (mono Float32), continuous ACROSS segments: the fractional read
 * position and the previous segment's last sample are carried, so segment boundaries do not click.
 * Done here (not by the browser, per AudioBuffer) so every segment joins the next one seamlessly.
 * Equal rates pass through untouched.
 */
export class LinearResampler {
  private readonly step: number;
  private pos = 1; // index into the virtual array [prev, ...input]
  private prev = 0;
  private readonly passthrough: boolean;

  constructor(inRate: number, outRate: number) {
    this.passthrough = inRate === outRate;
    this.step = inRate / outRate;
  }

  process(input: Float32Array): Float32Array {
    if (this.passthrough) return input;
    const n = input.length;
    if (n === 0) return new Float32Array(0);
    const out = new Float32Array(Math.ceil(n / this.step) + 2);
    let o = 0;
    let pos = this.pos;
    const at = (k: number) => (k === 0 ? this.prev : input[k - 1]);
    for (;;) {
      const i = Math.floor(pos);
      if (i + 1 > n) break;
      const frac = pos - i;
      out[o++] = at(i) * (1 - frac) + at(i + 1) * frac;
      pos += this.step;
    }
    this.pos = pos - n;
    this.prev = input[n - 1];
    return out.subarray(0, o);
  }
}
