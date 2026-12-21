// Gapless, pipelined speech scheduler for the Companion.
//
// Pure logic, no DOM and no imports: the platform (network, decoding, the
// AudioContext) is injected, so the same code runs in the app and in the
// simulated-clock test (tests/speech-gapless.test.mjs).
//
// What it does, compared with the old drainQueue()/prefetchTts() pair:
//   * Every chunk's TTS request starts as soon as the chunk is known, up to
//     `lookahead` chunks beyond the one being heard, with at most
//     `maxConcurrent` requests in flight. The old code only prefetched one
//     chunk, and only if it was already queued when the previous one started,
//     so the next sentence was usually fetched AFTER the current one ended: a
//     full provider round-trip (1.5 to 4 s) of silence.
//   * Decoded audio is handed to the playback env as soon as it is ready and in
//     order; the env schedules it back to back on the audio clock (WebAudio
//     `source.start(when)`), so there is no onended -> src swap -> play() hop.
//   * A chunk that never arrives does not stall the reply: requests time out,
//     failures are retried once, and a chunk still missing after
//     `lateSkipMs` of silence is skipped so the next one plays.
//   * stop() aborts every in-flight request and silences every scheduled clip
//     (barge-in / new turn).

export type ChunkState =
  | "queued"
  | "fetching"
  | "decoding"
  | "ready"
  | "enqueued"
  | "playing"
  | "done"
  | "skipped";

export type SkipReason = "failed" | "late" | "decode" | "playback";

export type SchedulerEnv<B, P> = {
  /** Monotonic milliseconds (stats and timers only; playback uses the audio clock). */
  now(): number;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
  /** Turn fetched audio into something playable. May throw. */
  decode(data: B): Promise<P>;
  /**
   * Plays `p` immediately after everything enqueued before it (plus `leadMs`
   * of silence). If nothing is playing it starts as soon as possible.
   */
  enqueue(
    p: P,
    o: {
      /** Position in the reply: a replacement must keep its place, never go to the end. */
      index: number;
      leadMs: number;
      onStart(): void;
      onEnd(): void;
      onError(e: unknown): void;
    },
  ): void;
  /** Silences and forgets everything scheduled. */
  stopAll(): void;
};

export type SchedulerOptions = {
  /** Chunks beyond the one being heard that may be requested ahead. */
  lookahead?: number;
  /** Requests in flight at once (providers cap concurrency; keep small). */
  maxConcurrent?: number;
  requestTimeoutMs?: number;
  /** Silence we tolerate waiting for the next chunk before skipping it. */
  lateSkipMs?: number;
  /** Fetch attempts per chunk (a thrown error / timeout is retried). */
  maxAttempts?: number;
  retryDelayMs?: number;
};

export const SCHEDULER_DEFAULTS: Required<SchedulerOptions> = {
  lookahead: 2,
  maxConcurrent: 2,
  requestTimeoutMs: 15_000,
  lateSkipMs: 9_000,
  maxAttempts: 2,
  retryDelayMs: 200,
};

export type ChunkInfo<M> = {
  index: number;
  text: string;
  pauseAfterMs: number;
  meta: M | undefined;
  state: ChunkState;
  skipReason?: SkipReason;
  addedAt: number;
  fetchStartedAt?: number;
  readyAt?: number;
  startedAt?: number;
  endedAt?: number;
};

export type SchedulerHooks<M, P = unknown> = {
  onStart?(chunk: ChunkInfo<M>): void;
  onEnd?(chunk: ChunkInfo<M>): void;
  /** The chunk will not be spoken (after recover() declined or failed). */
  onSkip?(chunk: ChunkInfo<M>, reason: SkipReason, error?: unknown): void;
  /**
   * A chunk is about to be skipped (failed / late / decode). Return a
   * replacement playable (e.g. the on-device voice) to play in its place, or
   * null to skip. Asked once per chunk: a failing replacement is skipped.
   */
  recover?(chunk: ChunkInfo<M>, reason: SkipReason, error?: unknown): P | null;
  /** Every added chunk is finished. Fires again if more chunks are added later. */
  onDrained?(chunks: readonly ChunkInfo<M>[]): void;
};

type Item<M, P> = ChunkInfo<M> & {
  playable?: P;
  recovered?: boolean;
  attempt: number;
  controller?: AbortController;
  timeout?: unknown;
  retryTimer?: unknown;
};

export class GaplessSpeechQueue<B, P, M = unknown> {
  private readonly o: Required<SchedulerOptions>;
  private readonly items: Item<M, P>[] = [];
  private nextEnqueue = 0;
  private lastPause = 0;
  private stopped = false;
  private drained = true;
  private lateTimer: unknown = null;
  private lateIndex = -1;
  private waiters: Array<() => void> = [];

  private readonly env: SchedulerEnv<B, P>;
  private readonly fetchAudio: (
    text: string,
    meta: M | undefined,
    signal: AbortSignal,
  ) => Promise<B | null>;
  private readonly hooks: SchedulerHooks<M, P>;

  constructor(
    env: SchedulerEnv<B, P>,
    fetchAudio: (text: string, meta: M | undefined, signal: AbortSignal) => Promise<B | null>,
    hooks: SchedulerHooks<M, P> = {},
    options: SchedulerOptions = {},
  ) {
    this.env = env;
    this.fetchAudio = fetchAudio;
    this.hooks = hooks;
    this.o = { ...SCHEDULER_DEFAULTS, ...options };
  }

  /** Read-only view of every chunk (for stats, tests and diagnostics). */
  get chunks(): readonly ChunkInfo<M>[] {
    return this.items;
  }

  get isStopped(): boolean {
    return this.stopped;
  }

  /** Adds a chunk to the end of the reply. Returns its index, or -1 once stopped. */
  add(text: string, o: { pauseAfterMs?: number; meta?: M } = {}): number {
    if (this.stopped) return -1;
    const index = this.items.length;
    this.items.push({
      index,
      text,
      pauseAfterMs: o.pauseAfterMs ?? 0,
      meta: o.meta,
      state: "queued",
      addedAt: this.env.now(),
      attempt: 0,
    });
    this.drained = false;
    this.pump();
    return index;
  }

  /** Resolves when every added chunk is finished (or immediately after stop()). */
  whenDrained(): Promise<void> {
    if (this.stopped || this.isDrained()) return Promise.resolve();
    return new Promise((resolve) => this.waiters.push(resolve));
  }

  /** Barge-in / new turn: abort requests, silence audio, forget everything. */
  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    this.clearLate();
    for (const it of this.items) {
      this.clearItemTimers(it);
      try {
        it.controller?.abort();
      } catch {
        /* noop */
      }
    }
    try {
      this.env.stopAll();
    } catch {
      /* noop */
    }
    this.releaseWaiters();
  }

  // ── internals ──────────────────────────────────────────────────────

  private isFinished(it: Item<M, P>) {
    return it.state === "done" || it.state === "skipped";
  }

  private isDrained() {
    return this.items.every((it) => this.isFinished(it));
  }

  private firstUnfinished(): number {
    for (const it of this.items) if (!this.isFinished(it)) return it.index;
    return this.items.length;
  }

  private inFlight(): number {
    let n = 0;
    for (const it of this.items) if (it.state === "fetching" || it.state === "decoding") n++;
    return n;
  }

  private audioActive(): boolean {
    return this.items.some((it) => it.state === "enqueued" || it.state === "playing");
  }

  private clearItemTimers(it: Item<M, P>) {
    if (it.timeout !== undefined) this.env.clearTimeout(it.timeout);
    if (it.retryTimer !== undefined) this.env.clearTimeout(it.retryTimer);
    it.timeout = undefined;
    it.retryTimer = undefined;
  }

  private clearLate() {
    if (this.lateTimer !== null) this.env.clearTimeout(this.lateTimer);
    this.lateTimer = null;
    this.lateIndex = -1;
  }

  private releaseWaiters() {
    const w = this.waiters;
    this.waiters = [];
    for (const r of w) r();
  }

  private pump(): void {
    if (this.stopped) return;
    this.enqueueReady();
    const base = this.firstUnfinished();
    for (const it of this.items) {
      if (it.state !== "queued" || it.retryTimer !== undefined) continue;
      if (it.index > base + this.o.lookahead) break;
      if (this.inFlight() >= this.o.maxConcurrent) break;
      this.startFetch(it);
    }
    this.checkIdle();
  }

  private enqueueReady(): void {
    while (this.nextEnqueue < this.items.length) {
      const it = this.items[this.nextEnqueue];
      if (it.state === "skipped") {
        this.nextEnqueue++;
        continue;
      }
      if (it.state !== "ready" || it.playable === undefined) break;
      this.nextEnqueue++;
      const p = it.playable;
      it.playable = undefined;
      this.enqueueNow(it, p);
    }
  }

  private enqueueNow(it: Item<M, P>, p: P): void {
    const lead = this.lastPause;
    this.lastPause = it.pauseAfterMs;
    it.state = "enqueued";
    try {
      this.env.enqueue(p, {
        index: it.index,
        leadMs: lead,
        onStart: () => this.handleStart(it),
        onEnd: () => this.handleEnd(it),
        onError: (e) => this.skip(it, "playback", e),
      });
    } catch {
      this.skip(it, "playback");
    }
  }

  private startFetch(it: Item<M, P>): void {
    it.state = "fetching";
    const attempt = ++it.attempt;
    it.fetchStartedAt ??= this.env.now();
    const controller = new AbortController();
    it.controller = controller;
    // A provider that never answers must not hold the reply hostage even if
    // the injected fetch ignores the abort signal.
    it.timeout = this.env.setTimeout(() => {
      try {
        controller.abort();
      } catch {
        /* noop */
      }
      this.attemptFailed(it, attempt);
    }, this.o.requestTimeoutMs);
    void this.run(it, controller, attempt);
  }

  private attemptFailed(it: Item<M, P>, attempt: number): void {
    if (this.stopped || it.attempt !== attempt || it.state !== "fetching") return;
    this.clearItemTimers(it);
    if (it.attempt < this.o.maxAttempts) {
      it.state = "queued";
      it.retryTimer = this.env.setTimeout(() => {
        it.retryTimer = undefined;
        this.pump();
      }, this.o.retryDelayMs);
      this.pump();
      return;
    }
    this.skip(it, "failed");
  }

  private async run(it: Item<M, P>, controller: AbortController, attempt: number): Promise<void> {
    let data: B | null;
    try {
      data = await this.fetchAudio(it.text, it.meta, controller.signal);
    } catch {
      this.attemptFailed(it, attempt);
      return;
    }
    if (this.stopped || it.attempt !== attempt || it.state !== "fetching") return;
    this.clearItemTimers(it);
    if (data === null) {
      this.skip(it, "failed");
      return;
    }
    it.state = "decoding";
    try {
      const p = await this.env.decode(data);
      if (this.stopped || it.state !== "decoding") return;
      it.playable = p;
      it.state = "ready";
      it.readyAt = this.env.now();
      this.pump();
    } catch {
      if (this.stopped || it.state !== "decoding") return;
      this.skip(it, "decode");
    }
  }

  private skip(it: Item<M, P>, reason: SkipReason, error?: unknown): void {
    if (this.stopped || this.isFinished(it)) return;
    this.clearItemTimers(it);
    try {
      it.controller?.abort();
    } catch {
      /* noop */
    }
    if (!it.recovered && this.hooks.recover) {
      let replacement: P | null = null;
      try {
        replacement = this.hooks.recover(it, reason, error);
      } catch {
        replacement = null;
      }
      if (replacement !== null) {
        it.recovered = true;
        it.readyAt = this.env.now();
        if (it.state === "enqueued" || it.state === "playing") {
          // Already handed to the player (e.g. an interrupted clip): play the
          // replacement right behind whatever is still queued for it.
          this.enqueueNow(it, replacement);
        } else {
          it.playable = replacement;
          it.state = "ready";
        }
        this.pump();
        return;
      }
    }
    it.state = "skipped";
    it.skipReason = reason;
    it.playable = undefined;
    this.hooks.onSkip?.(it, reason, error);
    this.pump();
  }

  private handleStart(it: Item<M, P>): void {
    if (this.stopped || this.isFinished(it)) return;
    it.state = "playing";
    it.startedAt = this.env.now();
    this.clearLate();
    this.hooks.onStart?.(it);
  }

  private handleEnd(it: Item<M, P>): void {
    if (this.stopped || it.state === "done") return;
    if (it.state === "enqueued") {
      // onEnd without onStart (very short clip, or a late timer): count it.
      it.startedAt ??= this.env.now();
      this.hooks.onStart?.(it);
    }
    it.state = "done";
    it.endedAt = this.env.now();
    this.hooks.onEnd?.(it);
    this.pump();
  }

  /**
   * Silence watchdog + drain detection. When no audio is queued and the next
   * chunk is not here yet, give it `lateSkipMs`, then skip it rather than
   * leave the reply hanging.
   */
  private checkIdle(): void {
    if (this.stopped) return;
    if (this.audioActive()) {
      this.clearLate();
      return;
    }
    if (this.isDrained()) {
      this.clearLate();
      if (!this.drained && this.items.length > 0) {
        this.drained = true;
        this.hooks.onDrained?.(this.items);
        this.releaseWaiters();
      }
      return;
    }
    const waitingOn = this.items[this.firstUnfinished()];
    if (!waitingOn) return;
    if (this.lateIndex === waitingOn.index) return;
    this.clearLate();
    this.lateIndex = waitingOn.index;
    this.lateTimer = this.env.setTimeout(() => {
      this.lateTimer = null;
      this.lateIndex = -1;
      const it = this.items[waitingOn.index];
      if (it && !this.isFinished(it) && !this.audioActive()) this.skip(it, "late");
    }, this.o.lateSkipMs);
  }
}
