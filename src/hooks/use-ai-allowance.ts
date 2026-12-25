// The signed-in user's AI allowance, read from the server. Re-reads after every
// paid call (see notifyAIUsage), when the app comes back to the foreground, when
// the network returns, and (optionally) on a slow poll while a screen is open.
// While a re-read is pending the meter says "checking" rather than showing an
// old number.
import { useEffect, useSyncExternalStore } from "react";
import { createAllowanceStore } from "@/lib/ai/allowance-store";
import { getAIAllowanceFn } from "@/lib/ai/allowance.functions";
import { AI_USAGE_EVENT } from "@/lib/ai/usage-events";
import type { AllowanceSnapshot, MeterView } from "@/lib/ai/allowance";

const store = createAllowanceStore({ fetchSnapshot: () => getAIAllowanceFn() });
/**
 * The latest allowance snapshot the server computed, or null while it is being re-read, after an
 * error, or before sign-in. Read-only: for the voice-turn preflight (voicePreflight), which only
 * refuses on a trustworthy "not enough" number and otherwise leaves the decision to the server.
 */
export function peekAllowanceSnapshot(): AllowanceSnapshot | null {
  const v = store.getView();
  return v.status === "ready" ? v.snapshot : null;
}

/** What the account may use has just changed (24 hours started, Premium bought): an old "used up" must not block a turn. */
export const refreshAIAllowance = (): Promise<void> => store.refresh();

/** "tester" or "admin" once the server's answer for the meter has said so. Asks nothing by itself. */
export const useKnownRole = () =>
  useSyncExternalStore(
    store.subscribe,
    () => store.getView().snapshot?.role ?? null,
    () => null,
  );

const SERVER_VIEW: MeterView = { status: "checking", snapshot: null };

export function useAIAllowance(userId: string | null, opts: { pollMs?: number } = {}): MeterView {
  const view = useSyncExternalStore(store.subscribe, store.getView, () => SERVER_VIEW);

  useEffect(() => {
    store.setUser(userId);
  }, [userId]);

  useEffect(() => {
    if (!userId) return;
    const onUsed = () => store.markUsed();
    const onForeground = () => {
      if (document.visibilityState === "visible") void store.refresh();
    };
    const onOnline = () => void store.refresh();
    window.addEventListener(AI_USAGE_EVENT, onUsed);
    document.addEventListener("visibilitychange", onForeground);
    window.addEventListener("focus", onForeground);
    window.addEventListener("online", onOnline);
    const poll = opts.pollMs
      ? window.setInterval(() => {
          if (document.visibilityState === "visible") void store.refresh({ quiet: true });
        }, opts.pollMs)
      : null;
    return () => {
      window.removeEventListener(AI_USAGE_EVENT, onUsed);
      document.removeEventListener("visibilitychange", onForeground);
      window.removeEventListener("focus", onForeground);
      window.removeEventListener("online", onOnline);
      if (poll != null) window.clearInterval(poll);
    };
  }, [userId, opts.pollMs]);

  return view;
}
