// Client-side holder of the server's allowance number. Framework-free so it can
// be tested without React. It never counts anything itself: every number it
// holds is a snapshot the server computed (allowance.server.ts), and whenever
// that number might be out of date it shows "checking" instead of the old value.
import type { AllowanceSnapshot, MeterView } from "./allowance";

export type AllowanceStoreDeps = {
  fetchSnapshot: () => Promise<AllowanceSnapshot>;
  /** Run `fn` after `ms`. Defaults to setTimeout; tests pass their own. */
  schedule?: (fn: () => void, ms: number) => unknown;
  /** Clock in ms. Defaults to Date.now; tests pass their own. */
  now?: () => number;
};

/**
 * Re-reads after a paid call. A spoken reply makes several paid calls in a row (one per
 * audio chunk), so usage notifications are COALESCED: one read once things go quiet
 * (QUICK_MS after the last notification, but never later than MAX_WAIT_MS after the first
 * one of a burst), and one more LATE_MS after the last notification, once a streamed reply
 * has been logged. Meter reads caused by usage are also capped per minute.
 */
export const QUICK_MS = 1500;
export const LATE_MS = 15000;
export const MAX_WAIT_MS = 8000;
export const MAX_USAGE_READS_PER_MINUTE = 6;

export function createAllowanceStore(deps: AllowanceStoreDeps) {
  const schedule =
    deps.schedule ?? ((fn: () => void, ms: number) => globalThis.setTimeout(fn, ms));
  let userId: string | null = null;
  let token = 0;
  let view: MeterView = { status: "checking", snapshot: null };
  const listeners = new Set<() => void>();
  const now = deps.now ?? (() => Date.now());
  let useGen = 0;
  let burstStart: number | null = null;
  let recentReads: number[] = [];

  const set = (next: MeterView) => {
    view = next;
    for (const l of [...listeners]) l();
  };

  /** Read the server's number. `quiet` keeps the current number visible while reading (background polling only). */
  async function refresh(opts: { quiet?: boolean } = {}): Promise<void> {
    if (!userId) return;
    const mine = ++token;
    const forUser = userId;
    if (!(opts.quiet && view.status === "ready")) set({ status: "checking", snapshot: null });
    try {
      const snapshot = await deps.fetchSnapshot();
      if (mine !== token || forUser !== userId) return; // superseded, or a different account now
      set({ status: "ready", snapshot });
    } catch {
      if (mine !== token || forUser !== userId) return;
      set({ status: "error", snapshot: null });
    }
  }

  return {
    getView: () => view,
    subscribe(l: () => void) {
      listeners.add(l);
      return () => {
        listeners.delete(l);
      };
    },
    /** The signed-in user changed (or signed out): drop the old number at once. */
    setUser(next: string | null) {
      if (next === userId) return;
      userId = next;
      token++;
      set({ status: "checking", snapshot: null });
      if (next) void refresh();
    },
    refresh,
    /**
     * A paid call just ended or was refused: stop showing the old number and re-read, but
     * coalesced (see QUICK_MS): a burst of notifications causes one quick read and one late
     * read, never one batch per notification.
     */
    markUsed() {
      if (!userId) return;
      if (view.status !== "checking") set({ status: "checking", snapshot: null });
      const t = now();
      if (burstStart === null) burstStart = t;
      const gen = ++useGen;
      const forUser = userId;
      const run = (quiet: boolean) => {
        if (gen !== useGen || forUser !== userId) return; // a newer notification (or account) owns the read
        const at = now();
        recentReads = recentReads.filter((x) => at - x < 60_000);
        if (recentReads.length >= MAX_USAGE_READS_PER_MINUTE) {
          // Over the cap: look again once the oldest read leaves the minute.
          schedule(() => run(quiet), 60_000 - (at - recentReads[0]) + 1);
          return;
        }
        recentReads.push(at);
        void refresh({ quiet });
      };
      const wait = Math.max(0, Math.min(QUICK_MS, burstStart + MAX_WAIT_MS - t));
      schedule(() => {
        if (gen === useGen) burstStart = null;
        run(false);
      }, wait);
      schedule(() => run(true), LATE_MS);
    },
  };
}

export type AllowanceStore = ReturnType<typeof createAllowanceStore>;
