// A spoken "one moment" cue for a slow reply, played by the phone's own voice.
//
// Pilot used to queue a random filler line ("Okay, give me a sec.") as a normal
// /api/tts clip BEFORE the recording was even transcribed. That cost allowance
// (about 30 units) and a TTS request on every turn, including turns that were
// then refused or silent, and the clip was cut off when the real first sentence
// arrived. Now nothing is spoken until the words are accepted and the reply is
// genuinely late; the cue uses the device voice (free, no network) and is
// dropped the moment the first real sentence is on its way.
//
// Pure: timers and the speaker are injected, so plain `node` / `bun` tests load it.

export const LATE_CUE_AFTER_MS = 2500;

export const LATE_CUES = [
  "One moment.",
  "Let me think about that.",
  "Okay, give me a sec.",
  "Hang on, thinking.",
] as const;

export type LateCueDeps = {
  /** Speaks the cue with the device voice only. */
  speak: (text: string) => void;
  setTimeout: (fn: () => void, ms: number) => unknown;
  clearTimeout: (handle: unknown) => void;
  /** Index source (0 <= n < 1), for variety. */
  random?: () => number;
  afterMs?: number;
  /**
   * True when the REAL reply is already audible. Checked again at the moment the cue would
   * speak, so a status event that has not been processed yet can never put the cue on top of
   * (or in front of) the reply: the cue is then dropped instead of spoken.
   */
  isReplyAudible?: () => boolean;
};

export type LateCue = {
  /** Call when the user's words were accepted and the reply is awaited. */
  arm(): void;
  /** Call when the first real reply sentence is on its way, or the turn ended. */
  cancel(): void;
  /** True once the cue has been spoken for the current arm. */
  readonly fired: boolean;
};

export function createLateCue(deps: LateCueDeps): LateCue {
  let handle: unknown = null;
  let fired = false;
  const pick = () =>
    LATE_CUES[
      Math.min(LATE_CUES.length - 1, Math.floor((deps.random ?? Math.random)() * LATE_CUES.length))
    ];
  const clear = () => {
    if (handle !== null) deps.clearTimeout(handle);
    handle = null;
  };
  return {
    arm() {
      clear();
      fired = false;
      handle = deps.setTimeout(() => {
        handle = null;
        if (deps.isReplyAudible?.()) return; // the reply beat the cue
        fired = true;
        deps.speak(pick());
      }, deps.afterMs ?? LATE_CUE_AFTER_MS);
    },
    cancel() {
      clear();
    },
    get fired() {
      return fired;
    },
  };
}
