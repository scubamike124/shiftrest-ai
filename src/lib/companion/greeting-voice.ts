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

/**
 * Storage key for one account. The day is kept per user id so a second account on
 * the same device gets its own first neural greeting, and nobody's day leaks to
 * another. The stored value stays a plain date. Null without a user id.
 */
export function greetingDayKey(userId: string | null | undefined): string | null {
  return userId ? `${GREETING_DAY_KEY}:${userId}` : null;
}

/** Local calendar day, e.g. "2026-12-22". */
export function localDayKey(d: Date): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/** Neural voice only when it has not already spoken a greeting today. */
export function chooseGreetingVoice(lastNeuralDay: string | null, now: Date): GreetingVoice {
  return lastNeuralDay === localDayKey(now) ? "device" : "neural";
}

/** The stored day for this account, or null (no user, no storage, blocked storage, nothing stored). */
export function readGreetingDay(
  storage?: StorageLike | null,
  userId?: string | null,
): string | null {
  const key = greetingDayKey(userId);
  if (!key) return null;
  try {
    const s = storage ?? (typeof localStorage !== "undefined" ? localStorage : null);
    return s?.getItem(key) ?? null;
  } catch {
    return null;
  }
}

export function writeGreetingDay(
  now: Date,
  storage?: StorageLike | null,
  userId?: string | null,
): void {
  const key = greetingDayKey(userId);
  if (!key) return;
  try {
    const s = storage ?? (typeof localStorage !== "undefined" ? localStorage : null);
    s?.setItem(key, localDayKey(now));
  } catch {
    /* blocked storage: the next visit simply uses the neural voice again */
  }
}

/**
 * Decides and records in one step. The day is recorded when the neural greeting
 * is REQUESTED (not when it succeeds), so a failing provider cannot make every
 * visit pay again. Without a user id the free device voice speaks and nothing is
 * stored: the paid voice is never chosen for an unknown account.
 */
export function pickGreetingVoice(
  now: Date,
  storage?: StorageLike | null,
  userId?: string | null,
): GreetingVoice {
  if (!greetingDayKey(userId)) return "device";
  const voice = chooseGreetingVoice(readGreetingDay(storage, userId), now);
  if (voice === "neural") writeGreetingDay(now, storage, userId);
  return voice;
}
