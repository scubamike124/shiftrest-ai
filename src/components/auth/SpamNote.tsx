import { useEffect, useState } from "react";
import { Mail } from "lucide-react";
import { type NoteLocale, pickNoteLocale, SPAM_NOTE } from "@/lib/auth/spam-note";

/**
 * Visible (never a toast) reminder, shown only while the customer is waiting for an email.
 * Same box styling as the other inline notices on /auth, but full-contrast text and a
 * `note` role so assistive technology announces it as supplementary information.
 *
 * `locale` is for tests and for callers that already know it; otherwise it follows the device
 * language after hydration (server render and first client render are always English, so the
 * markup cannot mismatch).
 */
export function SpamNote({ locale }: { locale?: NoteLocale }) {
  const [detected, setDetected] = useState<NoteLocale>("en");
  useEffect(() => {
    if (locale) return;
    const langs =
      typeof navigator === "undefined" ? [] : [...(navigator.languages ?? []), navigator.language];
    setDetected(pickNoteLocale(langs));
  }, [locale]);
  const active = locale ?? detected;
  return (
    <p
      role="note"
      data-testid="spam-note"
      lang={active === "es-MX" ? "es-MX" : "en"}
      className="flex items-start gap-2 rounded-xl border border-primary/40 bg-primary/10 px-3 py-2 text-xs leading-relaxed text-foreground"
    >
      <Mail className="mt-0.5 h-4 w-4 shrink-0 text-primary" aria-hidden="true" />
      <span>{SPAM_NOTE[active]}</span>
    </p>
  );
}
