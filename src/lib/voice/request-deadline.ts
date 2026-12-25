// Bounded waits for the two voice requests that had none: speech to text and the AI reply.
//
// Why: a request that never answers (a phone that changed network mid-upload, a provider that
// accepted the connection and then stalled) left the Companion on "Transcribing…" or "thinking"
// for good: the mic button stays disabled while either is pending, so the only way out was to
// leave the page. Text to speech already had its own bound (tts-fetch.ts, 12 s to first byte).
//
// Pure + dependency-free (no React, no DOM): plain `bun` / `node` tests can load it.

/** Longest the page waits for /api/stt (upload + transcription of one utterance of at most 15 s). */
export const STT_TIMEOUT_MS = 20_000;
/** Longest the page waits for the next piece of the AI reply (the first word included). */
export const AI_IDLE_TIMEOUT_MS = 30_000;

export type Deadline = {
  /** Pass to fetch(): aborted when the countdown runs out, or by the caller's own controller. */
  readonly signal: AbortSignal;
  /** True once the countdown (not the caller) aborted the request. */
  timedOut(): boolean;
  /** Data arrived: start the countdown again. No effect after clear() or a timeout. */
  touch(): void;
  /** The request is over: stop the countdown. */
  clear(): void;
};

export type DeadlineOptions = {
  /** Abort THIS controller on timeout (so a user "Stop" and the deadline share one signal). */
  controller?: AbortController;
  setTimeout?: (fn: () => void, ms: number) => unknown;
  clearTimeout?: (handle: unknown) => void;
};

export function startDeadline(ms: number, opts: DeadlineOptions = {}): Deadline {
  const controller = opts.controller ?? new AbortController();
  const set = opts.setTimeout ?? ((fn, t) => setTimeout(fn, t));
  const clear = opts.clearTimeout ?? ((h) => clearTimeout(h as ReturnType<typeof setTimeout>));
  let expired = false;
  let done = false;
  let handle: unknown = null;
  const arm = () => {
    handle = set(() => {
      handle = null;
      if (done) return;
      expired = true;
      done = true;
      controller.abort();
    }, ms);
  };
  arm();
  return {
    signal: controller.signal,
    timedOut: () => expired,
    touch() {
      if (done) return;
      if (handle !== null) clear(handle);
      arm();
    },
    clear() {
      done = true;
      if (handle !== null) clear(handle);
      handle = null;
    },
  };
}
