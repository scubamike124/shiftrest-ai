import { useQuery } from "@tanstack/react-query";
import { Lightbulb, RefreshCw } from "lucide-react";
import { aiCoachTip, AiRefusalError, type CoachTipResponse } from "@/lib/ai-client";
import { cardUpdatedText, dashboardQuery, dashboardSnapshot } from "@/lib/dashboard-ai";

/**
 * Lightweight, contextual coach tip card.
 * - Only an explicit refresh requests a tip (never on mount, focus or reconnect).
 * - The last tip is kept for this account only (per-user offline cache) and
 *   shown immediately with its age.
 * - Hidden entirely for guests (AI calls require auth + budget).
 */
export function CoachTipCard({
  signedIn,
  userId = null,
  context,
}: {
  signedIn: boolean;
  userId?: string | null;
  context?: string;
}) {
  const id = signedIn ? userId : null;
  const { data, isFetching, refetch, error, dataUpdatedAt } = useQuery(
    dashboardQuery<CoachTipResponse>("coach_tip", id, () => aiCoachTip({ context })),
  );

  if (!signedIn) return null;

  const updatedText = cardUpdatedText(
    dataUpdatedAt,
    data != null,
    dashboardSnapshot("coach_tip", id),
  );
  const failure = error
    ? error instanceof AiRefusalError
      ? error.message
      : "Couldn't load a fresh tip — try again in a moment."
    : null;

  return (
    <section className="rounded-2xl border border-border bg-card p-4">
      <header className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <span className="flex h-8 w-8 items-center justify-center rounded-xl bg-amber/15 text-amber">
            <Lightbulb className="h-4 w-4" />
          </span>
          <h3 className="text-sm font-semibold">Coach tip</h3>
        </div>
        <button
          onClick={() => id && refetch({ cancelRefetch: false })}
          disabled={isFetching || !id}
          className="rounded-lg p-1.5 text-muted-foreground hover:bg-secondary disabled:opacity-50"
          aria-label="Refresh tip"
        >
          <RefreshCw className={`h-4 w-4 ${isFetching ? "animate-spin" : ""}`} />
        </button>
      </header>
      <p className="mt-3 text-sm leading-relaxed">
        {failure && !data
          ? failure
          : isFetching && !data
            ? "Thinking…"
            : data?.tip ?? "Tap refresh for a contextual tip."}
      </p>
      {data && (updatedText || failure) && (
        <p className="mt-1.5 break-words text-[11px] text-muted-foreground" aria-live="polite">
          {updatedText}
          {failure ? ` ${failure}` : ""}
        </p>
      )}
    </section>
  );
}
