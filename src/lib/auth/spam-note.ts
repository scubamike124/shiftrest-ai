// The "check Spam / Junk" note shown wherever a customer is waiting for a verification email.
//
// The app has no general translation layer yet (the rest of /auth is English), so this one
// message carries its own two-locale catalogue. Choosing the locale is a pure function so it can
// be tested without a browser.

export type NoteLocale = "en" | "es-MX";

export const SPAM_NOTE: Record<NoteLocale, string> = {
  en: "Can't find your code? Check your Spam or Junk folder. If the message is from RestPilot, mark it as Not Junk.",
  "es-MX":
    "¿No encuentras tu código? Revisa tu carpeta de Spam o Correo no deseado. Si el mensaje es de RestPilot, márcalo como «No es spam».",
};

/** Spanish of any region gets the es-MX text; everything else gets English. */
export function pickNoteLocale(languages: readonly string[] | null | undefined): NoteLocale {
  for (const raw of languages ?? []) {
    const tag = String(raw ?? "").toLowerCase();
    if (tag === "es" || tag.startsWith("es-") || tag.startsWith("es_")) return "es-MX";
    if (tag === "en" || tag.startsWith("en-") || tag.startsWith("en_")) return "en";
  }
  return "en";
}
