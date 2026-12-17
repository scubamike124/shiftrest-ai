// The ElevenLabs voices RestPilot offers. Shared by the browser picker and the
// server speech routes, which refuse any voice id that is not listed here.

export const ELEVEN_VOICES = [
  { id: "EXAVITQu4vr4xnSDxMaL", label: "Sarah", tone: "Calm female · default" },
  { id: "JBFqnCBsd6RMkjVDRZzb", label: "George", tone: "Calm male" },
  { id: "Xb7hH8MSUJpSbSDYk0k2", label: "Alice", tone: "Warm British" },
  { id: "XrExE9yKIg1WjnnlVkGX", label: "Matilda", tone: "Soft Australian" },
] as const;

export const DEFAULT_ELEVEN_VOICE = "EXAVITQu4vr4xnSDxMaL";

/** The requested voice when RestPilot offers it, otherwise the default. */
export function resolveElevenVoice(requested: unknown): string {
  return typeof requested === "string" && ELEVEN_VOICES.some((v) => v.id === requested)
    ? requested
    : DEFAULT_ELEVEN_VOICE;
}
