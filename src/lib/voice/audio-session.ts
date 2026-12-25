// iPhone audio session type for spoken replies (WebKit Audio Session API, iOS 16.4+).
//
// Why: replies are played through Web Audio. A page that only uses Web Audio gets iOS's
// "ambient" audio session, which the ring/silent switch mutes: with the phone on silent the
// reply plays without a sound. `navigator.audioSession.type = "playback"` asks for the session
// media players use, which the switch does not mute.
//
// The microphone needs a recording session, which "playback" does not allow. So the type goes
// back to "auto" (WebKit's own choice, as before this file existed) BEFORE the page asks for the
// microphone, and stays "auto" for as long as a recorder holds a microphone stream. "playback"
// is requested only while no stream is held. Used by the live voice page only; it leaves the type
// as it found it, so the recorders of other pages run exactly as they did.
//
// Nothing happens where the API does not exist (Chrome, Firefox, iOS before 16.4). What it
// changes on a phone is checked with the ring/silent switch steps of the device test.
//
// Pure + dependency-free (no React): plain `bun` / `node` tests can load it.

type SessionHost = { audioSession?: { type: string } };

function host(): SessionHost | null {
  return typeof navigator === "undefined" ? null : (navigator as unknown as SessionHost);
}

let wantsPlayback = false;
let microphoneHolders = 0;

function apply(target: SessionHost | null): void {
  const session = target?.audioSession;
  if (!session) return;
  const type = microphoneHolders > 0 || !wantsPlayback ? "auto" : "playback";
  try {
    if (session.type !== type) session.type = type;
  } catch {
    /* a browser that refuses the type keeps its own choice */
  }
}

/**
 * Spoken replies are in use on this page: ask for the "playback" session whenever no microphone
 * stream is held. Call inside the tap that unlocks audio (LiveCompanion.tsx).
 */
export function preferPlaybackSession(target: SessionHost | null = host()): void {
  wantsPlayback = true;
  // After the current tap handler: a tap that also opens the microphone (microphoneWanted, later
  // in the same handler) then never switches to "playback" and straight back.
  void Promise.resolve().then(() => apply(target));
}

/**
 * A recorder is about to ask for the microphone. Call SYNCHRONOUSLY before getUserMedia: the
 * session type is "auto" from here until `microphoneReleased()`.
 */
export function microphoneWanted(target: SessionHost | null = host()): void {
  microphoneHolders += 1;
  apply(target);
}

/** The recorder stopped its microphone stream (or never got one). */
export function microphoneReleased(target: SessionHost | null = host()): void {
  microphoneHolders = Math.max(0, microphoneHolders - 1);
  apply(target);
}

/** The page that spoke is left: WebKit's own choice again, which other recorders rely on. */
export function leavePlaybackSession(target: SessionHost | null = host()): void {
  wantsPlayback = false;
  apply(target);
}

/** Test helper. */
export function resetAudioSessionForTests(): void {
  wantsPlayback = false;
  microphoneHolders = 0;
}
