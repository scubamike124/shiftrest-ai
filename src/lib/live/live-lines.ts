/** Why a call ended, as the page knows it, and the one plain sentence for it. */
export type LiveEnd =
  | "user"
  | "quiet" // tap mode: nobody tapped again after the answer
  | "no_speech"
  | "minutes"
  | "budget"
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
  | "elsewhere"
  | "hidden";

export const VOICE_LINES: Partial<Record<LiveEnd | "connect_unheard" | "mic_silent", string>> = {
  connect_unheard:
    "I couldn't connect, so I didn't hear you. Tap the mic to say it again, or type your message.",
  no_speech: "I didn't hear anything. Tap the mic and try again.",
  minutes: "Your voice minutes are used up. You can keep typing.",
  budget: "The $1.00 for voice tests is used up. You can keep typing.",
  idle: "I paused because it was quiet. Tap to talk again.",
  elsewhere: "We went on talking on your other screen. Tap to talk here again.",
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
  mic_silent:
    "No sound is coming from your microphone. Tap the mic to try again, or type your message.",
  mic_lost: "Your phone took the microphone away. Tap the mic to go on.",
};
