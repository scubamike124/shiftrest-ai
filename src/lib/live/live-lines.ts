/** Why a call ended, as the page knows it, and the one plain sentence for it. */
export type LiveEnd =
  | "user"
  | "quiet" // tap mode: nobody tapped again after the answer
  | "no_speech"
  | "minutes"
  | "budget"
  | "access"
  | "idle"
  | "time_limit"
  | "crisis"
  | "consent"
  | "provider"
  | "refused"
  | "off" // the live voice cannot start now; the voice of before can
  | "connect"
  | "network"
  | "mic_denied"
  | "mic_failed"
  | "mic_lost"
  | "sound" // the phone has stopped the sound, or the headphones are gone
  | "elsewhere"
  | "hidden";

/** After these the Companion with the usual voice takes over (routes/companion.tsx): never typing only. */
export const USUAL_VOICE_AFTER: ReadonlySet<LiveEnd> = new Set([
  "minutes",
  "budget",
  "off",
  "provider",
  "connect",
]);
const USUAL = "Tap the mic and we go on with the usual voice.";

export const VOICE_LINES: Partial<Record<LiveEnd | "connect_unheard" | "mic_silent", string>> = {
  connect_unheard: `I couldn't connect, so I didn't hear you. ${USUAL}`,
  no_speech: "I didn't hear anything. Tap the mic and try again.",
  minutes: `Your live voice minutes are used up. ${USUAL}`,
  budget: `The $1.00 for voice tests is used up. ${USUAL}`,
  off: `The live voice isn't available right now. ${USUAL}`,
  access:
    "Your full access has ended, so we stop talking here. Your history and everything you saved stay.",
  idle: "I paused because it was quiet. Tap to talk again.",
  elsewhere: "We went on talking on your other screen. Tap to talk here again.",
  time_limit: "That was a long talk, so I paused. Tap the mic to go on.",
  consent:
    "Talking is off because you withdrew AI data sharing. You can turn it on in Profile, Privacy.",
  provider: `The live voice has stopped. ${USUAL}`,
  refused: "Voice isn't available right now. You can keep typing.",
  connect: `I couldn't connect the live voice. ${USUAL}`,
  network: "The connection dropped. Tap the mic to go on, or type your message.",
  mic_denied:
    "The microphone is off for RestPilot. Turn it on in your settings, or type your message.",
  mic_failed: "The microphone didn't start. Tap to try again, or type your message.",
  mic_silent:
    "No sound is coming from your microphone. Tap the mic to try again, or type your message.",
  mic_lost: "Your phone took the microphone away. Tap the mic to go on.",
  sound: "I stopped because the sound was interrupted. Tap the mic to go on.",
};
