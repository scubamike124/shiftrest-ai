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
  /** Minimum level (RMS 0..1) that counts as voice. */
  threshold: number;
  /** Highest level the adaptive threshold may reach: speech at or above it ALWAYS counts as voice. */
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
  maxThreshold: 0.016,
  minElapsedMs: 600,
};

export type FrameResult = {
  /** This block counts as voice. */
  voiced: boolean;
  /** Set when the recording should end now. */
  end: EndReason | null;
};

/** Quiet audio kept in front of the first voiced block when the upload is trimmed (trimToSpeech). */
export const LEAD_KEEP_MS = 500;

/** Blocks that seed the noise floor. */
const SEED_BLOCKS = 3;
/** Used when the first blocks are not clearly quiet (never learned from speech). */
const DEFAULT_FLOOR = 0.006;

/** Mid-sentence silences shorter than this are not "pauses" worth adapting to. */
const PAUSE_MIN_MS = 500;

export class Endpointer {
  private readonly c: EndpointConfig;
  private readonly startedAt: number;
  private prevAt: number;
  /** Quiet audio since the last voiced block (ms). */
  quietMs = 0;
  private floor = -1;
  private seedMax = 0;
  private seedMin = Infinity;
  private seeded = 0;
  hasVoice = false;
  /** When the first voiced block arrived (the capture start until then). */
  firstVoiceAt: number;
  lastVoiceAt: number;
  /** Total time of voiced blocks so far (ms). */
  voicedMs = 0;
  /** Longest silence that was followed by more speech (ms). */
  longestPauseMs = 0;

  constructor(config: EndpointConfig, startedAt: number) {
    this.c = config;
    this.startedAt = startedAt;
    this.prevAt = startedAt;
    this.firstVoiceAt = startedAt;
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

  /**
   * The level that counts as voice right now (RMS): twice the noise floor, kept
   * between the configured minimum (0.012) and 0.016. Speech at or above 0.016 is
   * therefore ALWAYS voice, whatever the floor is.
   */
  levelThreshold(): number {
    const c = this.c;
    const ceiling = Math.max(c.threshold, c.maxThreshold);
    if (this.floor < 0) return c.threshold;
    return Math.min(ceiling, Math.max(c.threshold, this.floor * 2));
  }

  /** Noise floor estimate (RMS), or null before the first blocks. */
  noiseFloor(): number | null {
    return this.floor < 0 ? null : this.floor;
  }

  /** Audio duration drives speech detection. Wall time still bounds mic lifetime. */
  push(rms: number, now: number, blockMs?: number): FrameResult {
    const c = this.c;
    // A busy WebView can stall callbacks and then deliver several together.
    // The stall is not recorded silence and must not end a sentence.
    const dt = blockMs ?? Math.max(0, Math.min(250, now - this.prevAt));
    this.prevAt = now;

    // Noise floor. Seeded from the first 3 blocks ONLY if all three are below the
    // minimum voice level (a recording that starts mid-speech, or in noise louder
    // than that, uses the safe default instead). After that it can only go DOWN:
    // no block, whatever its level, ever raises it, so soft speech cannot push
    // the threshold above itself. Steady noise above 0.016 is therefore handled
    // exactly as before (it counts as voice).
    const level = this.levelThreshold();
    if (this.floor < 0) {
      this.seedMin = Math.min(this.seedMin, rms);
      this.seedMax = Math.max(this.seedMax, rms);
      if (++this.seeded >= SEED_BLOCKS) {
        this.floor =
          this.seedMax < c.threshold
            ? Math.max(0.0005, this.seedMin)
            : Math.min(DEFAULT_FLOOR, this.seedMin);
      }
    } else if (rms < this.floor) {
      this.floor = Math.max(0.0005, rms);
    }

    const voiced = rms > level;
    if (voiced) {
      if (this.hasVoice) {
        const gap = this.quietMs + dt;
        if (gap >= PAUSE_MIN_MS) this.longestPauseMs = Math.max(this.longestPauseMs, gap);
      }
      if (!this.hasVoice) this.firstVoiceAt = now;
      this.hasVoice = true;
      this.lastVoiceAt = now;
      this.voicedMs += dt;
      this.quietMs = 0;
    } else {
      this.quietMs += dt;
    }

    const elapsed = now - this.startedAt;
    // `maxMs` bounds the UTTERANCE, not the time the microphone has been open: it is counted from
    // the first voiced block. Counted from the start, someone who tapped and thought for a few
    // seconds before speaking was cut off mid-sentence (6 s of thinking left 9 s to speak). The
    // wait for a first word is bounded by `noSpeechMs`, so a capture is never open longer than
    // noSpeechMs + maxMs. The quiet lead-in that trimToSpeech keeps in front of the first word
    // counts as part of the utterance, so the uploaded audio is never longer than `maxMs`, the
    // same upper bound as before.
    const lead = Math.min(LEAD_KEEP_MS, this.firstVoiceAt - this.startedAt);
    const spoken = this.hasVoice ? now - this.firstVoiceAt + lead : elapsed;
    let end: EndReason | null = null;
    if (this.hasVoice && elapsed > c.minElapsedMs && this.quietMs > this.windowMs()) end = "silence";
    else if (!this.hasVoice && elapsed > c.noSpeechMs) end = "no_speech";
    else if (spoken > c.maxMs) end = "max_length";
    return { voiced, end };
  }
}

/** A recording stopped by hand sooner than this, with no voice in it, is a double tap, not an utterance. */
export const ACCIDENTAL_STOP_MS = 600;
/**
 * Nobody taps, says a word and taps again this fast: a hand-stopped recording this short is a
 * double tap even if a block counted as "voice" (the microphone's first block can carry a
 * start-up click).
 */
export const TOO_SHORT_TO_SPEAK_MS = 400;

/**
 * True for a recording the user stopped by hand almost at once: a double tap on the mic. One
 * audio block (85 ms) is already a valid upload, so such a tap used to be sent to speech to text
 * (a paid request, "Transcribing…", and whatever words the recogniser makes up for a fraction of
 * a second of room noise). Anything else is left to the transcript as before: a recording that
 * ended by itself, one with voice in it that lasted long enough to hold a word, and a longer
 * hand-stopped one without detected voice (a quiet speaker whose words stayed under the voice level).
 * `wavBytes` is the size of the 16 kHz / 16-bit mono WAV from wav-encoder.ts.
 */
export function isAccidentalStop(
  reason: EndReason | "manual" | undefined,
  heardVoice: boolean,
  wavBytes: number,
): boolean {
  if (reason !== "manual") return false;
  const ms = (Math.max(0, wavBytes - 44) / 32000) * 1000;
  return ms < TOO_SHORT_TO_SPEAK_MS || (!heardVoice && ms < ACCIDENTAL_STOP_MS);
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
  const leadKeep = opts.leadKeepMs ?? LEAD_KEEP_MS;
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
