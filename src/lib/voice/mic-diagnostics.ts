// Microphone diagnostics for the ?voiceDebug=1 panel (and ?debug=1).
//
// What a phone test needs to tell "the microphone never started" from "it started but no samples
// flowed" from "audio was captured but the server said no": the AudioContext state before and
// after resume, a resume rejection, the track's readyState / muted / enabled, how many audio
// frames arrived and how loud they were, the last getUserMedia error NAME, the size of the
// recorded blob and the HTTP status of /api/stt.
//
// Numbers and short technical labels only. No audio, no transcript, no device names, no user id.
// Nothing is kept or updated unless the panel is switched on (setEnabled), and nothing is sent
// anywhere: it lives in this page's memory.
//
// Pure + dependency-free so plain `node` / `bun` tests load it.

export type MicDiagnostics = {
  /** AudioContext.state when start() was called (inside the tap), before resume(). */
  ctxBefore: string | null;
  /** AudioContext.state after the tap-time resume() settled or the retry gave up. */
  ctxAfter: string | null;
  /** Whether the second resume (after the microphone permission) was needed. */
  resumeRetried: boolean;
  /** Error name + short message of a rejected resume(), trimmed. */
  resumeError: string | null;
  /** First audio track: MediaStreamTrack.readyState / muted / enabled. */
  trackReadyState: string | null;
  trackMuted: boolean | null;
  trackEnabled: boolean | null;
  /** Audio frames (onaudioprocess calls) received in the current / last capture. */
  frames: number;
  /** Loudness of the last frame and the loudest frame of this capture (0..1). */
  rms: number;
  peak: number;
  /** Ms from the tap to the first frame (null: none yet). */
  firstFrameMs: number | null;
  /** Name of the last getUserMedia / start error (e.g. NotAllowedError), never the message. */
  gumError: string | null;
  /** Why the last start() failed: context_not_running, no_frames, permission, other. */
  failure: string | null;
  /** Size of the last WAV blob that would be uploaded (0: nothing / too short). */
  blobBytes: number | null;
  /** HTTP status of the last POST /api/stt (0: network error). */
  sttStatus: number | null;
};

export const EMPTY_DIAGNOSTICS: MicDiagnostics = {
  ctxBefore: null,
  ctxAfter: null,
  resumeRetried: false,
  resumeError: null,
  trackReadyState: null,
  trackMuted: null,
  trackEnabled: null,
  frames: 0,
  rms: 0,
  peak: 0,
  firstFrameMs: null,
  gumError: null,
  failure: null,
  blobBytes: null,
  sttStatus: null,
};

/** Frame updates change this page's readout at most this often. */
export const DIAG_NOTIFY_MS = 250;

/** A short technical label for an error: its name and at most 80 characters of message. */
export function describeError(e: unknown): string {
  if (e && typeof e === "object") {
    const name = (e as { name?: unknown }).name;
    const msg = (e as { message?: unknown }).message;
    const n = typeof name === "string" && name ? name : "Error";
    const m = typeof msg === "string" ? msg.replace(/\s+/g, " ").trim().slice(0, 80) : "";
    return m ? `${n}: ${m}` : n;
  }
  return typeof e === "string" ? e.slice(0, 80) : "Error";
}

export function createMicDiagnostics(now: () => number = () => Date.now()) {
  let enabled = false;
  let data: MicDiagnostics = { ...EMPTY_DIAGNOSTICS };
  let ver = 0;
  let lastNotify = 0;
  const listeners = new Set<() => void>();
  const notify = (force: boolean) => {
    const t = now();
    if (!force && t - lastNotify < DIAG_NOTIFY_MS) return;
    lastNotify = t;
    data = { ...data }; // a new object for useSyncExternalStore
    ver++;
    listeners.forEach((l) => l());
  };
  return {
    /** Off by default. Turning it off forgets everything. */
    setEnabled(on: boolean) {
      if (enabled === on) return;
      enabled = on;
      if (!on) data = { ...EMPTY_DIAGNOSTICS };
      notify(true);
    },
    isEnabled: () => enabled,
    /** Merge facts. A no-op while the panel is off. `force` skips the notify throttle. */
    update(patch: Partial<MicDiagnostics>, force = true) {
      if (!enabled) return;
      data = { ...data, ...patch };
      notify(force);
    },
    /** One audio frame arrived: counts it and tracks loudness. Cheap; a no-op while off. */
    frame(rms: number, sinceTapMs: number | null) {
      if (!enabled) return;
      const first = data.frames === 0;
      data.frames += 1;
      data.rms = rms;
      if (rms > data.peak) data.peak = rms;
      if (first && sinceTapMs !== null) data.firstFrameMs = Math.max(0, Math.round(sinceTapMs));
      notify(first);
    },
    /** A new start(): clears the per-capture numbers, keeps blob / STT history. */
    beginCapture() {
      if (!enabled) return;
      data = {
        ...data,
        frames: 0,
        rms: 0,
        peak: 0,
        firstFrameMs: null,
        failure: null,
        gumError: null,
        resumeError: null,
        resumeRetried: false,
      };
      notify(true);
    },
    get: (): MicDiagnostics => data,
    subscribe(l: () => void) {
      listeners.add(l);
      return () => void listeners.delete(l);
    },
    version: () => ver,
  };
}

/** The page-wide instance (the recorder writes, the debug panel reads). */
export const micDiag = createMicDiagnostics();
