/** Why a call ended, as the page knows it, and the one plain sentence for it. */
export type LiveEnd =
  | "user"
  | "quiet" // tap mode: nobody tapped again after the answer
  | "no_speech"
  | "minutes"
  | "access"
  | "idle"
  | "time_limit"
  | "crisis"
  | "consent"
  | "provider"
  | "refused"
  | "connect"
  | "network"
  | "mic_denied"
  | "mic_failed"
  | "mic_lost"
  | "sound" // the phone has stopped the sound, or the headphones are gone
  | "hidden";

export const VOICE_LINES: Partial<Record<LiveEnd, string>> = {
  no_speech: "I didn't hear anything. Tap the mic and try again.",
  minutes: "Your voice minutes are used up. You can keep typing.",
  access:
    "Your full access has ended, so we stop talking here. Your history and everything you saved stay.",
  idle: "I stopped listening because it was quiet. Tap the mic to talk again.",
  time_limit: "That was a long talk, so I paused. Tap the mic to go on.",
  consent:
    "Talking is off because you withdrew AI data sharing. You can turn it on in Profile, Privacy.",
  provider: "The voice connection ended. Tap the mic to try again, or type your message.",
  refused: "Voice isn't available right now. You can keep typing.",
  connect: "I couldn't connect. Check your connection and tap the mic again, or type your message.",
  network: "The connection dropped. Tap the mic to go on, or type your message.",
  mic_denied:
    "The microphone is off for RestPilot. Turn it on in your settings, or type your message.",
  mic_failed: "The microphone didn't start. Tap to try again, or type your message.",
  mic_lost: "Your phone took the microphone away. Tap the mic to go on.",
  sound: "I stopped because the sound was interrupted. Tap the mic to go on.",
};
