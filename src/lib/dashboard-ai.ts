import { useQuery } from "@tanstack/react-query";
import { lsGet, lsSet } from "@/lib/offline/cache";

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

const minutes = { right_now: 15, tomorrow_preview: 180, daily_review: 1440, insights: 240 };
type Intent = keyof typeof minutes;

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
  const cached = userId
    ? lsGet<{ period: string; schedule: string; data: T }>(scope, userId)
    : null;
  const fresh =
    cached?.value?.period === period &&
    cached.value.schedule === schedule &&
    cached.savedAt <= now.getTime() &&
    now.getTime() - cached.savedAt < ttl;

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
    initialData: fresh ? cached.value.data : undefined,
    initialDataUpdatedAt: fresh ? cached.savedAt : undefined,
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
  return {
    ...query,
    isLoading: waiting || query.isLoading,
    isFetching: waiting || query.isFetching,
    isError: !!inputError || query.isError,
    error: inputError || query.error,
    refresh: () => {
      if (!access.ready) return access.retry();
      if (userId) void query.refetch({ cancelRefetch: false });
    },
  };
}
