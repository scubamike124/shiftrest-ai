/**
 * The two speech models at the Lovable gateway, and what takes their place. SERVER ONLY.
 *
 * OpenAI switches the present ones off, and from then on the gateway refuses them ("Requests fail",
 * https://docs.lovable.dev/features/ai-deprecated-models):
 *   openai/gpt-4o-mini-tts          6 January 2027
 *   openai/gpt-4o-mini-transcribe  26 February 2027
 * The gateway's own list (@lovable.dev/ai-gateway 0.4.1) offers no other OpenAI model that stays, so
 * Google's take over: by themselves a day before, or as soon as the gateway refuses the old one.
 * Until then nothing changes for anybody; /lab/pilot-realtime tries the new pair.
 */
export type SpeechRole = "read" | "listen";
const MODELS = {
  read: {
    now: "openai/gpt-4o-mini-tts",
    next: "google/gemini-2.5-flash-tts",
    from: Date.UTC(2027, 0, 5),
  },
  listen: {
    now: "openai/gpt-4o-mini-transcribe",
    next: "google/gemini-3.5-transcribe",
    from: Date.UTC(2027, 1, 25),
  },
} as const;

/** After a refusal the old model is not asked again for this long. */
const REFUSED_MS = 30 * 60_000;
const refusedUntil: Record<SpeechRole, number> = { read: 0, listen: 0 };
/** Test hook. */
export function resetSpeechModels(): void {
  refusedUntil.read = refusedUntil.listen = 0;
}

/** "There is no such model": never the fault of the request. */
export const gone = (status: number) => status === 404 || status === 410;

/** "I do not offer this": nothing was generated. Also what an invalid request gets, so both are asked. */
export const refused = (status: number) => gone(status) || status === 400 || status === 422;

/** Will the next one be asked first? */
export const nextInUse = (role: SpeechRole) =>
  Date.now() >= MODELS[role].from || Date.now() < refusedUntil[role];

/** Asks the model of today and, when the gateway does not take it, the next one. */
export async function withSpeechModel<T extends { res: Response }>(
  role: SpeechRole,
  /** Only the next one (the check page). */
  onlyNext: boolean,
  ask: (model: string, next: boolean) => Promise<T>,
): Promise<T & { model: string }> {
  const m = MODELS[role];
  if (onlyNext || nextInUse(role)) return { ...(await ask(m.next, true)), model: m.next };
  const first = await ask(m.now, false);
  if (!refused(first.res.status)) return { ...first, model: m.now };
  const { notifyOwnerAsync } = await import("@/lib/ops/alert.server");
  const replaced = () => {
    refusedUntil[role] = Date.now() + REFUSED_MS;
    notifyOwnerAsync({
      severity: "warning",
      service: role === "read" ? "tts" : "stt",
      message: "speech_model_replaced",
      meta: { status: first.res.status, model: m.next },
    });
  };
  // "There is no such model": remembered whatever becomes of the next one, so that nobody waits twice.
  const unknown = gone(first.res.status);
  if (unknown) replaced();
  const second = await ask(m.next, true);
  // Both refuse: it is the request, not the model.
  if (refused(second.res.status)) {
    void second.res.body?.cancel().catch(() => undefined);
    return { ...first, model: m.now };
  }
  void first.res.body?.cancel().catch(() => undefined);
  if (second.res.ok && !unknown) replaced();
  return { ...second, model: m.next };
}

/** The nine voices people can choose, and the Google voice closest in kind. */
const VOICES: Record<string, string> = {
  sage: "Sulafat",
  coral: "Zephyr",
  shimmer: "Achernar",
  nova: "Laomedeia",
  ash: "Schedar",
  ballad: "Umbriel",
  echo: "Iapetus",
  alloy: "Aoede",
  verse: "Puck",
};

/** Google's models take their own kind of request: style, pace and text are one instruction. */
export function geminiSpeechBody(o: {
  model: string;
  input: string;
  voice: string;
  speed: number;
  instructions: string;
}): string {
  const pace = o.speed < 0.97 ? " Speak a little slowly." : o.speed > 1.05 ? " Speak briskly." : "";
  const style = o.instructions.replace(/\bRespond in\b/g, "Speak in");
  return JSON.stringify({
    model: o.model,
    contents: [
      {
        role: "user",
        parts: [
          {
            text: `Read the text after "TEXT:" aloud, word for word. Add nothing and do not answer it. ${style}${pace}\n\nTEXT:\n${o.input}`,
          },
        ],
      },
    ],
    generationConfig: {
      responseModalities: ["AUDIO"],
      speechConfig: {
        voiceConfig: { prebuiltVoiceConfig: { voiceName: VOICES[o.voice] ?? VOICES.sage } },
      },
    },
  });
}

/** Raw samples as a whole WAV file, for a page that cannot play them while they come in. */
export async function wavOf(pcm: ReadableStream<Uint8Array>, rate: number): Promise<Blob> {
  const samples = await new Response(pcm).blob();
  const head = new DataView(new ArrayBuffer(44));
  const text = (at: number, s: string) =>
    [...s].forEach((c, i) => head.setUint8(at + i, c.charCodeAt(0)));
  text(0, "RIFF");
  head.setUint32(4, 36 + samples.size, true);
  text(8, "WAVEfmt ");
  head.setUint32(16, 16, true);
  head.setUint16(20, 1, true); // PCM
  head.setUint16(22, 1, true); // one channel
  head.setUint32(24, rate, true);
  head.setUint32(28, rate * 2, true);
  head.setUint16(32, 2, true);
  head.setUint16(34, 16, true);
  text(36, "data");
  head.setUint32(40, samples.size, true);
  return new Blob([head.buffer, samples], { type: "audio/wav" });
}
