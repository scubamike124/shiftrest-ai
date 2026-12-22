import { useQuery } from "@tanstack/react-query";
import { lsGet, lsRemove, lsSet } from "@/lib/offline/cache";

import type { Shift } from "@/lib/shifts";
import type { Prefs } from "@/lib/prefs";

type InputStatus = { isFetched: boolean; isSuccess: boolean; fetchStatus: string };

// initialData (including DEFAULT_PREFS) reports success before a real read.
// A hydrated snapshot can also look successful while the live read is in flight.
export function dashboardInputsReady(...inputs: InputStatus[]) {
  return inputs.every((q) => q.isFetched && q.isSuccess && q.fetchStatus === "idle");
}

type InputRead = InputStatus & {
  isError: boolean;
  refetch: (options: { cancelRefetch: boolean }) => unknown;
};

export function dashboardAccess(
  required: InputRead[],
  wearable: InputRead,
  online: boolean,
  loaded: boolean,
) {
  const inputs = [...required, wearable];
  const offline = !online || inputs.some((q) => q.fetchStatus === "paused");
  const failed = required.some((q) => q.isError && q.fetchStatus === "idle");
  // A completed wearable failure means no server sleep data. A pending read
  // must still settle before the first paid request.
  const ready =
    !offline &&
    !failed &&
    ((loaded && required.every((q) => q.isFetched && q.isSuccess)) ||
      (dashboardInputsReady(...required) &&
        (dashboardInputsReady(wearable) || (wearable.isError && wearable.fetchStatus === "idle"))));
  const error = offline
    ? new Error("You're offline. Reconnect to refresh your plan.")
    : failed
      ? new Error("Couldn't load your schedule. Try again.")
      : null;
  return {
    ready,
    error,
    retry() {
      for (const q of inputs) {
        if (
          q.fetchStatus !== "fetching" &&
          (!q.isSuccess || !q.isFetched || q.fetchStatus === "paused")
        ) {
          void q.refetch({ cancelRefetch: false });
        }
      }
    },
  };
}

export type DashboardAccess = ReturnType<typeof dashboardAccess>;

// Ignore countdowns, presentation fields, database IDs and server row order.
// Employer assignment matters because it can change commute windows.
export function dashboardSchedule(
  shifts: Shift[],
  prefs: Pick<Prefs, "cycleWeeks" | "cycleAnchor">,
) {
  const rows = shifts
    .map((s) => JSON.stringify([s.weekIndex, s.day, s.start, s.end, s.employerId ?? null]))
    .sort();
  return JSON.stringify([prefs.cycleWeeks, prefs.cycleWeeks > 1 ? prefs.cycleAnchor : null, rows]);
}

// DECISION (owner, 2026-12-22): automatic paid generation stays OFF. Opening
// Home, returning to it, a schedule edit, focus, reconnect or a cold start of
// the native app NEVER requests a card; only the card's Refresh button does.
// The optional "one automatic generation per card per day above a reserve" was
// considered and deliberately not built: five cards at once can still spend a
// large share of a 15,000-unit allowance, and a native cold-start loop could
// repeat it. What stays is the convenience: each card keeps its last result
// (per account, in the per-user offline cache) and shows it immediately with
// how old it is.
const minutes = { right_now: 15, tomorrow_preview: 180, daily_review: 1440, insights: 240, coach_tip: 240 };
type Intent = keyof typeof minutes;

/** A saved result is still shown, labelled with its age, for this long. */
export const SAVED_RESULT_MAX_AGE_MS = 7 * 24 * 3_600_000;

export function dashboardKey(
  intent: Intent,
  userId: string | null,
  now = new Date(),
  schedule = "",
) {
  const day = now.toDateString();
  const period = intent === "right_now" ? day + ":" + now.getHours() : day;
  return ["dashboard-ai", intent, userId, period, schedule] as const;
}

type Saved<T> = { period: string; schedule: string; data: T };

/** A cached entry is only used if it has exactly the shape this module writes. */
function validSaved<T>(v: unknown): v is Saved<T> {
  if (!v || typeof v !== "object") return false;
  const o = v as Record<string, unknown>;
  return typeof o.period === "string" && typeof o.schedule === "string" && o.data !== undefined && o.data !== null;
}

export type DashboardSnapshot<T> = {
  data: T;
  savedAt: number;
  /** Same period and schedule, and inside the card's time-to-live. */
  fresh: boolean;
  /** Saved for a different schedule than the one on screen now. */
  scheduleChanged: boolean;
};

/**
 * The last result saved for this account and card, or null. Reading is free:
 * it never requests anything. A malformed entry, one from the future (clock
 * change) or one older than SAVED_RESULT_MAX_AGE_MS is ignored; a malformed
 * entry is also removed.
 */
export function dashboardSnapshot<T>(
  intent: Intent,
  userId: string | null,
  now = new Date(),
  schedule = "",
): DashboardSnapshot<T> | null {
  if (!userId) return null;
  const scope = "dashboard:" + intent;
  const cached = lsGet<unknown>(scope, userId);
  if (!cached) return null;
  if (!validSaved<T>(cached.value)) {
    lsRemove(scope, userId);
    return null;
  }
  const age = now.getTime() - cached.savedAt;
  if (age < 0 || age >= SAVED_RESULT_MAX_AGE_MS) return null;
  const period = dashboardKey(intent, userId, now, schedule)[3];
  return {
    data: cached.value.data,
    savedAt: cached.savedAt,
    fresh:
      cached.value.period === period &&
      cached.value.schedule === schedule &&
      age < minutes[intent] * 60_000,
    scheduleChanged: cached.value.schedule !== schedule,
  };
}

/** "Updated just now", "Updated 5 min ago", "Updated 3 h ago", "Updated 2 d ago". */
export function formatUpdatedAgo(savedAt: number, now: number = Date.now()): string {
  const mins = Math.floor(Math.max(0, now - savedAt) / 60_000);
  if (mins < 1) return "Updated just now";
  if (mins < 60) return `Updated ${mins} min ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `Updated ${hours} h ago`;
  return `Updated ${Math.floor(hours / 24)} d ago`;
}

/** The age line for a card, plus a note when the result was made for an older schedule. */
export function cardUpdatedText(
  dataUpdatedAt: number,
  hasData: boolean,
  snapshot: { savedAt: number; scheduleChanged: boolean } | null,
  now: number = Date.now(),
): string | null {
  if (!hasData || !dataUpdatedAt) return null;
  const age = formatUpdatedAgo(dataUpdatedAt, now);
  return snapshot && snapshot.savedAt === dataUpdatedAt && snapshot.scheduleChanged
    ? `${age}. Your schedule changed since. Refresh to update.`
    : age;
}

export function dashboardQuery<T>(
  intent: Intent,
  userId: string | null,
  fetchCard: (id: string) => Promise<T>,
  now = new Date(),
  schedule = "",
) {
  const queryKey = dashboardKey(intent, userId, now, schedule);
  const period = queryKey[3];
  const scope = "dashboard:" + intent;
  const ttl = minutes[intent] * 60_000;
  const saved = dashboardSnapshot<T>(intent, userId, now, schedule);

  return {
    queryKey,
    // Only a card's Refresh action may spend allowance. A cache miss,
    // schedule edit, invalidation or return to Home must remain a read.
    enabled: false,
    refetchOnMount: false,
    staleTime: ttl,
    gcTime: ttl,
    retry: false,
    retryOnMount: false,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    // The last saved result is shown even when it is old; its age is shown with it.
    initialData: saved ? saved.data : undefined,
    initialDataUpdatedAt: saved ? saved.savedAt : undefined,
    queryFn: async (ctx: { signal: AbortSignal }) => {
      if (!userId) throw new Error("Sign in to load this card");
      const data = await fetchCard(userId);
      // Read the signal only after the request. This preserves in-flight sharing
      // during a quick unmount while honoring explicit cancellation on sign-out.
      if (!ctx.signal.aborted) lsSet(scope, userId, { period, schedule, data });
      return data;
    },
  };
}

export function useDashboardCard<T>(
  intent: Intent,
  userId: string | null,
  fetchCard: (id: string) => Promise<T>,
  schedule: string,
  access: DashboardAccess,
) {
  const options = dashboardQuery(intent, userId, fetchCard, new Date(), schedule);
  // Reading an account's matching cached result never requires a paid request.
  const query = useQuery(options);
  const waiting = !!userId && !access.ready && !access.error && !query.data;
  const inputError = !query.data && access.error;
  const snapshot = dashboardSnapshot<T>(intent, userId, new Date(), schedule);
  return {
    ...query,
    isLoading: waiting || query.isLoading,
    isFetching: waiting || query.isFetching,
    isError: !!inputError || query.isError,
    error: inputError || query.error,
    /** "Updated 3 h ago" for the result on screen, or null when there is none. */
    updatedText: cardUpdatedText(query.dataUpdatedAt, query.data != null, snapshot),
    /** Why the last Refresh did not replace the result on screen (the old result stays). */
    refreshError: query.data != null && query.error ? query.error.message : null,
    refresh: () => {
      if (!access.ready) return access.retry();
      if (userId) void query.refetch({ cancelRefetch: false });
    },
  };
}
