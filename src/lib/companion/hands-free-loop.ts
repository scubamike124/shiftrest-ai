// Hands-free conversation loop for the tap-to-talk fallback.
//
// Pure logic, no React, no DOM, no audio: every side effect is injected, so the
// rules can be unit-tested with a fake clock and a fake recorder
// (tests/hands-free-loop.test.ts).
//
// Shape of one session:
//   1. The user TAPS the mic (iOS requires a gesture for the first start).
//      The page calls `start()` and opens the recorder itself.
//   2. When that capture ends the page calls `captureEnded(outcome)`.
//   3. After a reply is sent the page calls `replyDone(...)`; if the reply is
//      being spoken the loop waits for `speechFinished()`.
//   4. After a short settle delay (so the speaker tail is gone) the loop asks
//      `gate()` whether it is safe to listen, and then calls `listen()`
//      programmatically. Go to 2.
//
// The loop NEVER records while the assistant is speaking: `gate()` must say
// "wait" for as long as audio is playing, a reply is streaming, a transcript is
// being fetched or the recorder is busy.

export const HANDS_FREE_MAX_TURNS = 20;
/** Consecutive empty captures after which the loop gives up. */
export const HANDS_FREE_MAX_SILENT = 2;
/** Pause between the end of the reply audio and reopening the mic. */
export const HANDS_FREE_SETTLE_MS = 700;
export const HANDS_FREE_POLL_MS = 250;
/** Longest the loop waits for `gate()` to stop saying "wait". */
export const HANDS_FREE_MAX_GATE_WAIT_MS = 30_000;
/** Longest the loop waits for a reply (or its audio) before it stops. */
export const HANDS_FREE_MAX_REPLY_WAIT_MS = 90_000;
/**
 * Longest a capture may stay open: the recorder's own limits (up to noSpeechMs 10 s
 * of waiting for the first word, then maxMs 15 s of speech; see endpointing.ts) plus
 * 5 s. A capture still open after that means the audio graph is dead (iOS
 * interruption), so the loop stops and closes the mic instead of sitting on it.
 */
export const HANDS_FREE_MAX_LISTEN_MS = 30_000;
/**
 * How long the loop waits for the one tap that restarts it after the phone interrupted page
 * audio (call, Siri, another app). Then it ends with an "interrupted" message.
 */
export const HANDS_FREE_MAX_TAP_WAIT_MS = 120_000;

export type HandsFreeStopReason =
  | "user" // tapped the mic or the toggle
  | "no_speech" // two empty captures in a row
  | "error" // recorder, transcription, reply or audio failed
  | "hidden" // tab hidden / app backgrounded
  | "consent" // AI permission not granted
  | "crisis" // crisis card is showing: never auto-listen
  | "allowance" // the user's own AI allowance is used up: every further request would be refused
  | "muted" // voice replies off or quiet hours: nothing to wait for
  | "max_turns" // bounded loop: ask the user to tap again
  | "stalled" // waited too long for the reply or the audio
  | "interrupted" // the phone paused page audio and nobody tapped to continue
  | "unmount";

export type GateSnapshot = {
  visible: boolean;
  consentGranted: boolean;
  crisisCard: boolean;
  /**
   * The server refused a request because the user's own AI allowance is used up, and
   * that is recent enough to still hold. Optional so older callers keep working.
   */
  allowanceExhausted?: boolean;
  /** Voice replies on and not in quiet hours / quiet mode. */
  repliesAudible: boolean;
  /** Reply audio is playing, or queued and not yet finished. */
  speaking: boolean;
  /** A reply is still streaming in. */
  sending: boolean;
  /** A recorded utterance is being transcribed. */
  transcribing: boolean;
  /** The recorder is starting, recording or encoding. */
  micBusy: boolean;
};

export type GateResult =
  | { kind: "ok" }
  | { kind: "wait" }
  | { kind: "stop"; reason: HandsFreeStopReason };

/** Hard stops win over waiting: a crisis or a backgrounded app never waits. */
export function evaluateGate(s: GateSnapshot): GateResult {
  if (!s.visible) return { kind: "stop", reason: "hidden" };
  if (!s.consentGranted) return { kind: "stop", reason: "consent" };
  if (s.crisisCard) return { kind: "stop", reason: "crisis" };
  // Never record an utterance that the next request would refuse anyway.
  if (s.allowanceExhausted) return { kind: "stop", reason: "allowance" };
  if (!s.repliesAudible) return { kind: "stop", reason: "muted" };
  if (s.speaking || s.sending || s.transcribing || s.micBusy) return { kind: "wait" };
  return { kind: "ok" };
}

export type CaptureOutcome = "speech" | "silence" | "error";

/** An utterance counts as speech only if the recorder heard voice AND the transcript is not empty. */
export function classifyCapture(heardVoice: boolean, transcript: string | null | undefined): CaptureOutcome {
  if (!heardVoice) return "silence";
  return (transcript ?? "").trim() ? "speech" : "silence";
}

/** What to tell the user when the loop stops by itself (null: say nothing). */
export function stopMessage(reason: HandsFreeStopReason): string | null {
  switch (reason) {
    case "user":
    case "unmount":
    case "hidden":
    case "consent":
    // The refusal itself was shown once (toast + chat line); a second "something went
    // wrong" would be wrong and noisy.
    case "allowance":
      return null;
    case "no_speech":
      return "I didn't hear anything, so hands-free is paused. Tap the mic to continue.";
    case "error":
      return "Hands-free stopped because something went wrong. Tap the mic to try again.";
    case "crisis":
      return "Hands-free is paused. Take your time. Tap the mic whenever you want to talk.";
    case "muted":
      return "Hands-free needs voice replies on. Turn them on (and leave quiet hours) to keep talking hands-free.";
    case "max_turns":
      return "That was a long conversation, so hands-free is paused. Tap the mic to keep going.";
    case "stalled":
      return "Hands-free paused because the reply took too long. Tap the mic to continue.";
    case "interrupted":
      return "Hands-free paused because your phone stopped audio for this page. Tap the mic to continue.";
  }
}

export type HandsFreeTimers = {
  set(fn: () => void, ms: number): unknown;
  clear(handle: unknown): void;
};

export type HandsFreeDeps = {
  timers: HandsFreeTimers;
  now(): number;
  /** Is it safe to open the mic right now? Evaluated before every reopen. */
  gate(): GateResult;
  /**
   * Open the recorder (programmatically). Resolves true if it is now recording, "needs_tap" if
   * the phone has paused page audio and only a tap (a user gesture) can restart it, false for
   * any other failure.
   */
  listen(): Promise<boolean | "needs_tap">;
  /** The loop is waiting for one tap to continue (audio was interrupted). Show it. Optional. */
  onNeedsTap?(): void;
  /** Called exactly once per session when it ends. The page cancels any open capture here. */
  onStop(reason: HandsFreeStopReason): void;
};

type Phase = "off" | "listening" | "awaiting_reply" | "awaiting_speech" | "cooldown" | "needs_tap";

export class HandsFreeLoop {
  private deps: HandsFreeDeps;
  private _phase: Phase = "off";
  private _turns = 0;
  private _silentStreak = 0;
  private _lastStop: HandsFreeStopReason | null = null;
  private timer: unknown = null;
  private guardTimer: unknown = null;
  private listenTimer: unknown = null;
  /** Bumped by start(): async results from an earlier session are ignored. */
  private session = 0;
  /** Bumped by every reopen attempt (and by an interruption): older listen() results are stale. */
  private attempt = 0;
  private gateWaitStart = 0;
  private opening = false;
  /** The recorder has delivered its audio; the loop is now in speech-to-text. */
  private captureClosedFlag = false;

  constructor(deps: HandsFreeDeps) {
    this.deps = deps;
  }

  get active(): boolean {
    return this._phase !== "off";
  }
  get phase(): Phase {
    return this._phase;
  }
  get turns(): number {
    return this._turns;
  }
  get silentStreak(): number {
    return this._silentStreak;
  }
  get lastStopReason(): HandsFreeStopReason | null {
    return this._lastStop;
  }

  /** Begin a session. Call from a user tap; the caller opens the first capture itself. */
  start(): void {
    this.clearTimers();
    this._turns = 0;
    this._silentStreak = 0;
    this._lastStop = null;
    this.opening = false;
    this.captureClosedFlag = false;
    this.session += 1;
    this._phase = "listening";
  }

  /**
   * The recorder's own stop callback fired (silence cut-off, max length or a tap):
   * the mic is closed. The listen watchdog ends here; speech-to-text is bounded by
   * the reply wait instead, so a long utterance plus a slow upload is not an error.
   */
  captureClosed(): void {
    if (this._phase !== "listening") return;
    this.clearListenWatchdog();
    this.captureClosedFlag = true;
    this.armGuard();
  }

  /** The recorder is confirmed open: from now on a capture may not outlive the watchdog. */
  markListening(): void {
    if (this._phase === "listening" && !this.captureClosedFlag) this.armListenWatchdog();
  }

  /**
   * Other audio started while the mic was open (greeting, narration, replay):
   * the capture was thrown away, so go back to waiting for a quiet moment.
   * Not counted as silence.
   */
  captureInterrupted(): void {
    if (this._phase !== "listening") return;
    // The reopen that is still in flight was cancelled by the caller: its listen()
    // will resolve false, which is not a failure. The cooldown reopens instead.
    this.attempt += 1;
    this.opening = false;
    this.scheduleReopen();
  }

  /** End the session. Idempotent; `onStop` runs once. */
  stop(reason: HandsFreeStopReason): void {
    if (this._phase === "off") return;
    this._phase = "off";
    this._lastStop = reason;
    this.opening = false;
    this.session += 1;
    this.clearTimers();
    this.deps.onStop(reason);
  }

  /** The current capture ended (auto-silence cut-off, max length, or the user finishing it). */
  captureEnded(outcome: CaptureOutcome): void {
    if (this._phase !== "listening") return;
    this.clearListenWatchdog();
    if (outcome === "error") return this.stop("error");
    if (outcome === "silence") {
      this._silentStreak += 1;
      if (this._silentStreak >= HANDS_FREE_MAX_SILENT) return this.stop("no_speech");
      return this.scheduleReopen();
    }
    this._silentStreak = 0;
    this._turns += 1;
    this._phase = "awaiting_reply";
    this.armGuard();
  }

  /**
   * The reply to the utterance has finished streaming. `spoke` is true while
   * its audio is still queued or playing; the loop then waits for
   * `speechFinished()`. `ok` is false when the reply failed; `failReason` says why
   * (default "error"; "allowance" when the user's own allowance was refused).
   */
  replyDone(spoke: boolean, ok = true, failReason: HandsFreeStopReason = "error"): void {
    if (this._phase !== "awaiting_reply") return;
    if (!ok) return this.stop(failReason);
    if (spoke) {
      this._phase = "awaiting_speech";
      this.armGuard();
      return;
    }
    this.afterReply();
  }

  /** The assistant's audio for this reply has fully played (or was skipped). */
  speechFinished(): void {
    if (this._phase !== "awaiting_speech") return;
    this.afterReply();
  }

  private afterReply(): void {
    this.clearGuard();
    if (this._turns >= HANDS_FREE_MAX_TURNS) return this.stop("max_turns");
    this.scheduleReopen();
  }

  private scheduleReopen(): void {
    this.clearTimers();
    this._phase = "cooldown";
    this.gateWaitStart = this.deps.now();
    this.timer = this.deps.timers.set(() => this.tryOpen(), HANDS_FREE_SETTLE_MS);
  }

  private tryOpen(): void {
    this.timer = null;
    if (this._phase !== "cooldown") return;
    const g = this.deps.gate();
    if (g.kind === "stop") return this.stop(g.reason);
    if (g.kind === "wait") {
      if (this.deps.now() - this.gateWaitStart > HANDS_FREE_MAX_GATE_WAIT_MS) return this.stop("stalled");
      this.timer = this.deps.timers.set(() => this.tryOpen(), HANDS_FREE_POLL_MS);
      return;
    }
    if (this.opening) return;
    this.opening = true;
    this._phase = "listening";
    this.captureClosedFlag = false;
    const sid = this.session;
    const aid = ++this.attempt;
    // Armed BEFORE the recorder opens: a start that hangs (an iOS audio context that
    // never resumes) must not leave the mic open with nothing to time it out.
    this.armListenWatchdog();
    let p: Promise<boolean | "needs_tap">;
    try {
      p = this.deps.listen();
    } catch {
      this.opening = false;
      return this.stop("error");
    }
    // A result that arrives after the session ended (or a new one began) is stale.
    p.then(
      (ok) => {
        if (sid !== this.session || aid !== this.attempt) return;
        this.opening = false;
        if (ok === "needs_tap") return this.needTap();
        if (!ok) this.stop("error");
      },
      () => {
        if (sid !== this.session || aid !== this.attempt) return;
        this.opening = false;
        this.stop("error");
      },
    );
  }

  /**
   * The programmatic reopen failed because the phone paused page audio: without a user gesture
   * the AudioContext cannot be resumed. Do not stop silently: stay in the session and wait for
   * ONE tap (resumeFromTap), for a bounded time.
   */
  private needTap(): void {
    if (this._phase !== "listening") return;
    this.clearTimers();
    this._phase = "needs_tap";
    this.captureClosedFlag = false;
    this.guardTimer = this.deps.timers.set(() => {
      this.guardTimer = null;
      if (this._phase === "needs_tap") this.stop("interrupted");
    }, HANDS_FREE_MAX_TAP_WAIT_MS);
    this.deps.onNeedsTap?.();
  }

  /** True while the loop waits for the tap that restarts it. */
  get needsTap(): boolean {
    return this._phase === "needs_tap";
  }

  /**
   * The user tapped while the loop waited for a tap: continue the same session (turn count and
   * silent streak are kept). The caller opens the first capture itself, inside that tap, then
   * calls markListening(). Returns false when the loop was not waiting.
   */
  resumeFromTap(): boolean {
    if (this._phase !== "needs_tap") return false;
    this.clearTimers();
    this.opening = false;
    this.captureClosedFlag = false;
    this.session += 1; // an older reopen's late result is stale
    this._phase = "listening";
    return true;
  }

  private armListenWatchdog(): void {
    this.clearListenWatchdog();
    this.listenTimer = this.deps.timers.set(() => {
      this.listenTimer = null;
      if (this._phase === "listening") this.stop("error");
    }, HANDS_FREE_MAX_LISTEN_MS);
  }

  private clearListenWatchdog(): void {
    if (this.listenTimer !== null) this.deps.timers.clear(this.listenTimer);
    this.listenTimer = null;
  }

  private armGuard(): void {
    this.clearGuard();
    this.guardTimer = this.deps.timers.set(() => {
      this.guardTimer = null;
      if (
        this._phase === "awaiting_reply" ||
        this._phase === "awaiting_speech" ||
        (this._phase === "listening" && this.captureClosedFlag)
      ) {
        this.stop("stalled");
      }
    }, HANDS_FREE_MAX_REPLY_WAIT_MS);
  }

  private clearGuard(): void {
    if (this.guardTimer !== null) this.deps.timers.clear(this.guardTimer);
    this.guardTimer = null;
  }

  private clearTimers(): void {
    if (this.timer !== null) this.deps.timers.clear(this.timer);
    this.timer = null;
    this.clearGuard();
    this.clearListenWatchdog();
  }
}

// ── Recorder glue (pure: the page passes the real recorder, tests a fake) ─────

export type RecorderLike = {
  start(onStop: (blob: Blob | null, meta: { heardVoice: boolean }) => void): Promise<void>;
  /** Why the last start() failed (optional: recorders without it never report "needs_tap"). */
  getFailure?(): string | null;
  /** Stops recording OR aborts a start that is still opening; discards the audio. */
  cancel(): void;
  getState(): string;
};

/**
 * Programmatic reopen. If the loop was stopped while the recorder was still
 * opening, the mic is closed again and nothing is captured.
 */
export async function openCapture(
  loop: { active: boolean },
  rec: RecorderLike,
  onStop: (blob: Blob | null, meta: { heardVoice: boolean }) => void,
): Promise<boolean | "needs_tap"> {
  await rec.start(onStop);
  if (!loop.active) {
    rec.cancel();
    return false;
  }
  if (rec.getState() === "listening") return true;
  // The phone paused page audio (or the graph delivers no sound) and a programmatic start
  // cannot resume it: that is a "tap to continue", not an error.
  const why = rec.getFailure?.();
  return why === "context_not_running" || why === "no_frames" ? "needs_tap" : false;
}

/** End the session (if any) and throw away anything the mic has (hard reset, Stop). */
export function stopAndDiscard(
  loop: { active: boolean; stop(reason: HandsFreeStopReason): void },
  rec: Pick<RecorderLike, "cancel">,
  reason: HandsFreeStopReason = "user",
): void {
  if (loop.active) loop.stop(reason);
  // Also a plain tap-to-talk capture: after Stop or a reset nothing may be sent.
  rec.cancel();
}

/**
 * Other speech began while the mic is open (first-gesture greeting, action
 * narration, replay): never record the assistant as the user. Returns true if a
 * capture was discarded. In a session the loop goes back to waiting.
 */
export function onSpeechStartedWhileOpen(
  loop: { active: boolean; captureInterrupted(): void },
  rec: Pick<RecorderLike, "cancel" | "getState">,
): boolean {
  const st = rec.getState();
  if (st !== "listening" && st !== "requesting") return false;
  rec.cancel();
  if (loop.active) loop.captureInterrupted();
  return true;
}
