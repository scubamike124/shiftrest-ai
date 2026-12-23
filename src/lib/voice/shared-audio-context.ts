// ONE AudioContext for the whole Companion: reply playback (lib/companion/speak.ts) and the
// microphone recorder (useMicRecorder.ts) use the same one, so a single user gesture that creates
// and resumes it unlocks both directions. Before this, the recorder made its own context AFTER
// the iOS microphone prompt (outside the tap), which is why the first tap could fail with
// "Couldn't start the microphone" and the second worked.
//
// Pure + dependency-free (no React): plain `bun` / `node` tests can load it.

let shared: AudioContext | null = null;

function contextClass(): typeof AudioContext | null {
  if (typeof window === "undefined") return null;
  const w = window as unknown as { AudioContext?: typeof AudioContext; webkitAudioContext?: typeof AudioContext };
  return w.AudioContext ?? w.webkitAudioContext ?? null;
}

/**
 * The shared context, created on first use (null when the browser has none). Call this
 * SYNCHRONOUSLY inside the tap handler, before any await: iOS only lets a context start
 * (or resume) from a user gesture. A closed context is replaced.
 */
export function getSharedAudioContext(): AudioContext | null {
  if (shared && shared.state !== "closed") return shared;
  const Ctx = contextClass();
  if (!Ctx) return null;
  try {
    shared = new Ctx();
  } catch {
    shared = null;
  }
  return shared;
}

/** The shared context if one exists already; never creates one. */
export function peekSharedAudioContext(): AudioContext | null {
  return shared && shared.state !== "closed" ? shared : null;
}

/** Test helper: forget the shared context (does not close it). */
export function resetSharedAudioContextForTests(): void {
  shared = null;
}
