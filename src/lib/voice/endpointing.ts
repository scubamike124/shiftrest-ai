// End-of-speech detection for the push-to-talk / hands-free recorder (issue #108).
//
// Replaces the recorder's single fixed rule ("2.2 s of quiet after the last
// voiced block") with an adaptive one, and trims what is uploaded:
//
//   * The quiet window is short for a normal utterance and longer only for a
//     short one ("Hey…") or for a speaker who has already shown long mid-
//     sentence pauses. `silenceMs` (the old option) stays as the hard upper
//     bound, so this is never slower than before.
//   * The "voiced" level adapts to steady background noise (a fan, a car, a
//     ward). With a fixed 0.012 level, a room that is always louder than that
//     never goes "quiet", and the recording only ended at the 15 s maximum.
//   * Leading and trailing silence are cut from the audio before upload (a
//     little is kept on both sides so words are never clipped).
//
// Pure and dependency-free: unit-tested directly (tests/voice-endpointing.test.ts,
// and through the real hook in tests/mic-recorder.test.ts).
//
// Correctness over speed: iPhone users pause 1 s or more mid-sentence (that is why
// the window once went from 1.0 s to 2.2 s), so the normal window stays at 1.5 s,
// above the longest ordinary mid-sentence pause, and only adapts upward.

export type EndReason = "silence" | "no_speech" | "max_length";

export type EndpointConfig = {
  /** Upper bound of the quiet window (ms). The adaptive window never exceeds it. */
  silenceMs: number;
  /** Quiet window for an utterance that already has `shortUtteranceMs` of speech. */
  baseSilenceMs: number;
  /** Quiet window while the utterance is still very short. */
  shortSilenceMs: number;
  shortUtteranceMs: number;
  /** Minimum level (RMS 0..1) that counts as voice. Raised above steady noise. */
  threshold: number;
  /** Upper bound for the adaptive level. */
  maxThreshold: number;
  noSpeechMs: number;
  maxMs: number;
  /** Never end on silence before this much was recorded. */
  minElapsedMs: number;
};

export const ENDPOINT_DEFAULTS: Omit<
  EndpointConfig,
  "silenceMs" | "noSpeechMs" | "maxMs" | "threshold"
> = {
  baseSilenceMs: 1500,
  shortSilenceMs: 1800,
  shortUtteranceMs: 1500,
  maxThreshold: 0.04,
  minElapsedMs: 600,
};

export type FrameResult = {
  /** This block counts as voice. */
  voiced: boolean;
  /** Set when the recording should end now. */
  end: EndReason | null;
};

/** Blocks that seed the noise floor, and the highest value a seed may take. */
const SEED_BLOCKS = 3;
const SEED_CAP = 0.01;
/** Share of the gap to a noise block that the floor closes per block (slow). */
const FLOOR_RISE = 0.03;

/** Mid-sentence silences shorter than this are not "pauses" worth adapting to. */
const PAUSE_MIN_MS = 500;

export class Endpointer {
  private readonly c: EndpointConfig;
  private readonly startedAt: number;
  private prevAt: number;
  private floor = -1;
  private seedMin = Infinity;
  private seeded = 0;
  hasVoice = false;
  lastVoiceAt: number;
  /** Total time of voiced blocks so far (ms). */
  voicedMs = 0;
  /** Longest silence that was followed by more speech (ms). */
  longestPauseMs = 0;

  constructor(config: EndpointConfig, startedAt: number) {
    this.c = config;
    this.startedAt = startedAt;
    this.prevAt = startedAt;
    this.lastVoiceAt = startedAt;
  }

  /** The quiet window that currently applies (ms). */
  windowMs(): number {
    const c = this.c;
    let w = this.voicedMs < c.shortUtteranceMs ? c.shortSilenceMs : c.baseSilenceMs;
    // A speaker who pauses mid-sentence gets more room, up to the old fixed value.
    if (this.longestPauseMs >= PAUSE_MIN_MS) {
      w = Math.max(w, this.longestPauseMs * 1.4 + 400);
    }
    return Math.min(w, c.silenceMs);
  }

  /** The level that counts as voice right now (RMS). */
  levelThreshold(): number {
    const c = this.c;
    if (this.floor < 0) return c.threshold;
    return Math.min(c.maxThreshold, Math.max(c.threshold, this.floor * 2 + 0.002));
  }

  /** Noise floor estimate (RMS), or null before the first block. */
  noiseFloor(): number | null {
    return this.floor < 0 ? null : this.floor;
  }

  /** Feed one audio block: its RMS level and the time it arrived. */
  push(rms: number, now: number): FrameResult {
    const c = this.c;
    const dt = Math.max(0, Math.min(250, now - this.prevAt));
    this.prevAt = now;

    // Noise floor. It is learned ONLY from blocks that are not voiced (at or
    // below the current level), so speech can never raise it: the first few
    // blocks seed it (never above SEED_CAP, so a recording that starts mid-speech
    // or in loud noise keeps a level that real speech clears), quiet blocks pull
    // it down at once, and noise just under the level raises it slowly.
    const level = this.levelThreshold();
    const seeding = this.floor < 0;
    if (seeding) {
      this.seedMin = Math.min(this.seedMin, rms);
      if (++this.seeded >= SEED_BLOCKS)
        this.floor = Math.min(SEED_CAP, Math.max(0.0005, this.seedMin));
    } else if (rms <= level) {
      this.floor =
        rms < this.floor ? Math.max(0.0005, rms) : this.floor + (rms - this.floor) * FLOOR_RISE;
    }

    // While the floor is still being seeded (the first ~0.25 s) only a clearly loud
    // block counts as voice, so steady noise cannot fake speech before it is known as noise.
    const voiced = rms > (seeding ? c.maxThreshold : level);
    if (voiced) {
      if (this.hasVoice) {
        const gap = now - this.lastVoiceAt;
        if (gap >= PAUSE_MIN_MS) this.longestPauseMs = Math.max(this.longestPauseMs, gap);
      }
      this.hasVoice = true;
      this.lastVoiceAt = now;
      this.voicedMs += dt;
    }

    const elapsed = now - this.startedAt;
    const sinceVoice = now - this.lastVoiceAt;
    let end: EndReason | null = null;
    if (this.hasVoice && elapsed > c.minElapsedMs && sinceVoice > this.windowMs()) end = "silence";
    else if (!this.hasVoice && elapsed > c.noSpeechMs) end = "no_speech";
    else if (elapsed > c.maxMs) end = "max_length";
    return { voiced, end };
  }
}

export type TrimOptions = {
  /** Audio kept before the first voiced block (ms). */
  leadKeepMs?: number;
  /** Audio kept after the last voiced block (ms). */
  tailKeepMs?: number;
};

/**
 * Drops silence before the first and after the last voiced block. `voiced[i]`
 * says whether `chunks[i]` was voiced. With no voiced block at all the audio is
 * returned UNCHANGED, as before this module existed: tap-to-talk still uploads
 * it (the transcript decides), hands-free skips it because no voice was heard.
 * Every voiced block is always kept.
 */
export function trimToSpeech(
  chunks: Float32Array[],
  voiced: readonly boolean[],
  sampleRate: number,
  opts: TrimOptions = {},
): Float32Array[] {
  const leadKeep = opts.leadKeepMs ?? 500;
  const tailKeep = opts.tailKeepMs ?? 500;
  let first = -1;
  let last = -1;
  for (let i = 0; i < chunks.length; i++) {
    if (voiced[i]) {
      if (first < 0) first = i;
      last = i;
    }
  }
  if (first < 0) return chunks;
  const chunkMs = (idx: number) => (chunks[idx].length / sampleRate) * 1000;
  let start = first;
  for (let ms = 0; start > 0 && ms < leadKeep; ) {
    start--;
    ms += chunkMs(start);
  }
  let end = last;
  for (let ms = 0; end < chunks.length - 1 && ms < tailKeep; ) {
    end++;
    ms += chunkMs(end);
  }
  return start === 0 && end === chunks.length - 1 ? chunks : chunks.slice(start, end + 1);
}
