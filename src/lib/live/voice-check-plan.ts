/** What the voice check does next, from what it has measured so far. Pure; see the lab page. */
import type { LiveEngine } from "./live-pricing";

export type CheckMode = "handsfree" | "tap";
export type CheckTurn = {
  /** End of the recorded question to the first sound of the answer; null when none came. */
  firstSoundMs: number | null;
  /** How long the answer was heard, and how many characters it had. */
  heardMs: number;
  chars: number;
  /** The <audio> element was playing, not muted, and its time moved. */
  playing: boolean;
  /** The answer ended with its sentence and lasted as long as its text needs. */
  complete: boolean;
};
export type CheckResult = {
  stage: 1 | 2;
  engine: LiveEngine;
  mode: CheckMode;
  /** Why the call did not start (a code), or null. */
  refused: string | null;
  connectMs: number | null;
  end: string;
  turns: CheckTurn[];
  expected: number;
  /** Answers the voice service itself reports as not finished; null when it does not say. */
  cut: number | null;
};
export type CheckStep = { stage: 1 | 2; engine: LiveEngine; mode: CheckMode; clips: string[] };

export const CONVERSATIONS = 10;
export const TARGET_MS = 3000;
export const FIRST_TRIES = 2;
const ENGINES: LiveEngine[] = ["gateway", "direct"];

export const passed = (r: CheckResult) =>
  r.refused === null &&
  !r.cut &&
  r.turns.length === r.expected &&
  r.turns.every((t) => t.firstSoundMs !== null && t.playing && t.complete);

export function median(values: number[]): number | null {
  if (!values.length) return null;
  const v = [...values].sort((a, b) => a - b);
  const m = v.length >> 1;
  return v.length % 2 ? v[m] : Math.round((v[m - 1] + v[m]) / 2);
}
/** Times to the first sound. A sound before the end of the question is a fault, not a fast answer. */
export const soundTimes = (rs: CheckResult[]) =>
  rs.flatMap((r) =>
    r.turns.map((t) => t.firstSoundMs).filter((x): x is number => x !== null && x >= 0),
  );

/** An engine is out after two failed conversations, or when five are done and it is too slow. */
export function outOfTheRace(rs: CheckResult[]): boolean {
  if (rs.filter((r) => !passed(r)).length >= 2) return true;
  const m = median(soundTimes(rs));
  return rs.length >= 5 && m !== null && m > TARGET_MS;
}

export function nextStep(
  results: CheckResult[],
  usdPerMinute: Partial<Record<LiveEngine, number>>,
): CheckStep | { done: "passed" | "failed"; engine: LiveEngine | null } {
  // One try each, and a second one for an engine whose first try failed: it may have been a hiccup.
  for (const engine of ENGINES) {
    const tries = results.filter((r) => r.stage === 1 && r.engine === engine);
    if (tries.length < FIRST_TRIES && !tries.some(passed))
      return { stage: 1, engine, mode: "handsfree", clips: ["coffee", "nap", "asleep"] };
  }
  const order = ENGINES.filter((e) =>
    results.some((r) => r.stage === 1 && r.engine === e && passed(r)),
  ).sort((a, b) => (usdPerMinute[a] ?? 1) - (usdPerMinute[b] ?? 1));
  for (const engine of order) {
    const mine = results.filter((r) => r.stage === 2 && r.engine === engine);
    if (outOfTheRace(mine)) continue;
    for (const mode of ["handsfree", "tap"] as const) {
      const n = mine.filter((r) => r.mode === mode).length;
      if (n < CONVERSATIONS)
        return { stage: 2, engine, mode, clips: n % 2 ? ["nap", "asleep"] : ["coffee", "asleep"] };
    }
    return { done: mine.every(passed) ? "passed" : "failed", engine };
  }
  return { done: "failed", engine: null };
}

const NAMES: Record<LiveEngine, string> = {
  gateway: "GPT-Live through Lovable",
  direct: "GPT-Realtime mini at OpenAI",
};
const KEYS: Record<LiveEngine, string> = { gateway: "LOVABLE_API_KEY", direct: "OPENAI_API_KEY" };

/** What the page shows about each engine: one line that can be read from a screenshot. */
export function report(results: CheckResult[]): string[] {
  return ENGINES.flatMap((engine) => {
    const mine = results.filter((r) => r.engine === engine);
    if (!mine.length) return [];
    const started = mine.filter((r) => r.refused === null);
    if (!started.length) {
      const why = mine[mine.length - 1].refused ?? "";
      return [
        why === "key_not_set"
          ? `${NAMES[engine]}: could not start. The key ${KEYS[engine]} is not set on the server.`
          : `${NAMES[engine]}: could not start. The service refused the call (${why.replace(/^refused:/, "")}).`,
      ];
    }
    const mid = median(soundTimes(started));
    const wait = mid === null ? "no answer heard" : `typical wait ${(mid / 1000).toFixed(1)} s`;
    const unknown = engine === "direct" ? started.filter((r) => r.cut === null).length : 0;
    return [
      `${NAMES[engine]}: ${mine.filter(passed).length} of ${mine.length} conversations good, ${wait}` +
        (unknown ? `, ${unknown} without the service's own report.` : "."),
    ];
  });
}
