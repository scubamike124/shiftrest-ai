// Client-side holder of the server's allowance number. Framework-free so it can
// be tested without React. It never counts anything itself: every number it
// holds is a snapshot the server computed (allowance.server.ts), and whenever
// that number might be out of date it shows "checking" instead of the old value.
import type { AllowanceSnapshot, MeterView } from "./allowance";

export type AllowanceStoreDeps = {
  fetchSnapshot: () => Promise<AllowanceSnapshot>;
  /** Run `fn` after `ms`. Defaults to setTimeout; tests pass their own. */
  schedule?: (fn: () => void, ms: number) => unknown;
};

/** Re-reads after a paid call: soon, then again once a streamed reply has been logged. */
export const AFTER_USE_DELAYS_MS = [1500, 6000, 15000] as const;

export function createAllowanceStore(deps: AllowanceStoreDeps) {
  const schedule =
    deps.schedule ?? ((fn: () => void, ms: number) => globalThis.setTimeout(fn, ms));
  let userId: string | null = null;
  let token = 0;
  let view: MeterView = { status: "checking", snapshot: null };
  const listeners = new Set<() => void>();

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
    /** A paid call just ended or was refused: stop showing the old number, re-read now and again shortly. */
    markUsed() {
      if (!userId) return;
      set({ status: "checking", snapshot: null });
      AFTER_USE_DELAYS_MS.forEach((ms, i) => {
        schedule(() => void refresh({ quiet: i > 0 }), ms);
      });
    },
  };
}

export type AllowanceStore = ReturnType<typeof createAllowanceStore>;
