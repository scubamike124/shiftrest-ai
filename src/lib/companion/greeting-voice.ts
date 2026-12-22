// Which voice speaks the Companion's opening line.
//
// The greeting (~70 characters) used to be an /api/tts request on the first tap
// of EVERY page visit: about 70 units of the AI allowance each time, a rate-limit
// slot, a provider cost, and a request in flight right when the user starts to
// talk. Now the neural (paid) voice speaks it at most once per local day on this
// device; every later visit that day uses the phone's own voice, which costs
// nothing and sends nothing. The greeting text is always shown either way.
//
// Pure and dependency-free (the storage is passed in) so plain `node` / `bun`
// tests load it.

export const GREETING_DAY_KEY = "restpilot:companion:neural-greeting-day";

export type GreetingVoice = "neural" | "device";

type StorageLike = Pick<Storage, "getItem" | "setItem">;

/** Local calendar day, e.g. "2026-12-22". */
export function localDayKey(d: Date): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/** Neural voice only when it has not already spoken a greeting today. */
export function chooseGreetingVoice(lastNeuralDay: string | null, now: Date): GreetingVoice {
  return lastNeuralDay === localDayKey(now) ? "device" : "neural";
}

/** The stored day, or null (no storage, blocked storage, nothing stored). */
export function readGreetingDay(storage?: StorageLike | null): string | null {
  try {
    const s = storage ?? (typeof localStorage !== "undefined" ? localStorage : null);
    return s?.getItem(GREETING_DAY_KEY) ?? null;
  } catch {
    return null;
  }
}

export function writeGreetingDay(now: Date, storage?: StorageLike | null): void {
  try {
    const s = storage ?? (typeof localStorage !== "undefined" ? localStorage : null);
    s?.setItem(GREETING_DAY_KEY, localDayKey(now));
  } catch {
    /* blocked storage: the next visit simply uses the neural voice again */
  }
}

/**
 * Decides and records in one step. The day is recorded when the neural greeting
 * is REQUESTED (not when it succeeds), so a failing provider cannot make every
 * visit pay again.
 */
export function pickGreetingVoice(now: Date, storage?: StorageLike | null): GreetingVoice {
  const voice = chooseGreetingVoice(readGreetingDay(storage), now);
  if (voice === "neural") writeGreetingDay(now, storage);
  return voice;
}
