import { VOICE_OPTIONS } from "@/lib/voice/profile";

// Live voices by language: [feminine, masculine]
// (https://developers.openai.com/api/docs/guides/live-conversations, "Voice options").
const VOICES: Record<string, [string, string]> = {
  "en-GB": ["halo", "vesper"],
  "en-AU": ["pearl", "ripple"],
  en: ["gleam", "meridian"],
  "es-ES": ["senda", "lino"],
  es: ["luciernaga", "destello"],
  fr: ["brise", "sillage"],
  de: ["nuri", "flitz"],
  pt: ["bossa", "tempo"],
  ja: ["harema", "shida"],
  ko: ["noeul", "sandeul"],
  zh: ["bailin", "tanyang"],
  hi: ["nira", "nira"],
};

/** The live voice closest to the voice and language chosen in Profile. */
export function liveVoice(
  language: string | null | undefined,
  voiceId: string | null | undefined,
): string {
  const lang = language || "en-US";
  const pair = VOICES[lang] ?? VOICES[lang.slice(0, 2)];
  if (!pair) return "marin"; // the provider's default voice
  const male = VOICE_OPTIONS.find((v) => v.id === voiceId)?.gender === "male";
  return pair[male ? 1 : 0];
}
