/**
 * What somebody says before the talk is connected. The microphone is open a moment after the tap, the
 * voice service answers a second or more later; without this the first words would be lost.
 *
 * Until `open` the words are kept in memory, on the device. Then they are sent as ordinary sound on the
 * talk's own track, followed by what is being said now; pauses are left out, so the delay is gone at the
 * first pause. `open` tells when nothing is left: from there on the microphone itself is sent, as in a
 * talk that was connected before anybody spoke. Nothing is stored, and `release` forgets everything.
 */
const BLOCK = 2048;
/** Kept from before the first loud block, so that the beginning of a word is not cut. */
const BEFORE_MS = 300;
/** A pause up to this length belongs to the speech. */
const PAUSE_MS = 500;
const MAX_MS = 30_000;
const VOICE = 0.01;
/** Speech this loud counts in any noise. */
const LOUD = 0.03;

export type HeldSpeech = {
  /** Sent instead of the microphone until everything kept has been sent. */
  track: MediaStreamTrack;
  /** Somebody has spoken. */
  spoke(): boolean;
  /** How far behind the sound that is sent is. */
  lagMs(): number;
  /** How long ago the last word was. */
  quietMs(): number;
  open(onEmpty: () => void): void;
  release(): void;
};

/** The words themselves, without any browser part: one block in, one block out. */
export class SpeechLine {
  private kept: Float32Array[] = [];
  private before: Float32Array[] = [];
  private floor = 1;
  quiet = Infinity;
  private flowing = false;
  spoke = false;
  constructor(private readonly blockMs: number) {}

  get lagMs() {
    return this.kept.length * this.blockMs;
  }
  open() {
    this.flowing = true;
  }
  /** Forgets everything. */
  clear() {
    this.kept = [];
    this.before = [];
    this.flowing = this.spoke = false;
    this.quiet = Infinity;
  }
  /** Returns what is to be sent for this block; null for silence. */
  next(block: Float32Array): Float32Array | null {
    const level = Math.sqrt(block.reduce((n, v) => n + v * v, 0) / block.length);
    // Follows a quiet room at once, and a noise only slowly.
    this.floor = level < this.floor ? level : this.floor * 1.01 + 1e-6;
    const loud = level > Math.min(LOUD, Math.max(VOICE, this.floor * 3));
    this.quiet = loud ? 0 : this.quiet + this.blockMs;
    if (loud) this.spoke = true;
    if (this.quiet <= PAUSE_MS) {
      if (this.lagMs < MAX_MS) this.kept.push(...this.before, block);
      this.before = [];
    } else {
      this.before.push(block);
      while (this.before.length * this.blockMs > BEFORE_MS) this.before.shift();
    }
    return this.flowing ? (this.kept.shift() ?? null) : null;
  }
  /** Everything has been sent, and nobody is in the middle of a word. */
  get empty() {
    return this.flowing && this.kept.length === 0 && this.quiet > PAUSE_MS;
  }
}

/**
 * A real microphone always has some noise, however quiet the room is. Nothing but exact zeros is one that is
 * still being switched on, or that does not work.
 */
const isSound = (block: Float32Array) => block.some((v) => v !== 0);

/** Tells once when the first real sound comes out of a microphone. The answer stops looking for it. */
export function hearsSound(ctx: AudioContext, mic: MediaStream, onSound: () => void): () => void {
  const source = ctx.createMediaStreamSource(mic);
  const look = ctx.createAnalyser();
  source.connect(look);
  const block = new Float32Array(look.fftSize);
  const stop = () => {
    clearInterval(timer);
    source.disconnect();
  };
  const timer = setInterval(() => {
    look.getFloatTimeDomainData(block);
    if (!isSound(block)) return;
    stop();
    onSound();
  }, 40);
  return stop;
}

/** `onRecording`: the first sound has arrived, so from now on nothing is lost. Null when not possible. */
export function holdSpeech(
  ctx: AudioContext,
  mic: MediaStream,
  onRecording: () => void,
): HeldSpeech | null {
  try {
    const line = new SpeechLine((BLOCK / ctx.sampleRate) * 1000);
    const source = ctx.createMediaStreamSource(mic);
    const node = ctx.createScriptProcessor(BLOCK, 1, 1);
    const out = ctx.createMediaStreamDestination();
    // Safari runs the node only while it leads to the speaker; nothing is heard of it.
    const mute = ctx.createGain();
    mute.gain.value = 0;
    let started = false;
    let onEmpty: (() => void) | null = null;
    node.onaudioprocess = (e) => {
      const block = new Float32Array(e.inputBuffer.getChannelData(0));
      const send = line.next(block);
      if (send) e.outputBuffer.getChannelData(0).set(send);
      if (!started && isSound(block)) {
        started = true;
        onRecording();
      }
      if (onEmpty && line.empty) {
        const done = onEmpty;
        onEmpty = null;
        done();
      }
    };
    source.connect(node);
    node.connect(out);
    node.connect(mute).connect(ctx.destination);
    return {
      track: out.stream.getAudioTracks()[0],
      spoke: () => line.spoke,
      lagMs: () => Math.round(line.lagMs),
      quietMs: () => Math.round(line.quiet),
      open(done) {
        line.open();
        onEmpty = done;
      },
      release() {
        node.onaudioprocess = null;
        onEmpty = null;
        line.clear();
        source.disconnect();
        node.disconnect();
        mute.disconnect();
        out.stream.getTracks().forEach((t) => t.stop());
      },
    };
  } catch {
    return null;
  }
}
