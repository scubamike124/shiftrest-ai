import { useDashboardCard, type DashboardAccess } from "@/lib/dashboard-ai";
import { Sun, RefreshCw, TrendingUp, TrendingDown, Minus, CheckCircle2, AlertCircle, Target } from "lucide-react";
import { aiDailyReview } from "@/lib/ai-client";
import { FeedbackChips } from "./FeedbackChips";
import { RecommendationActions, WhyButton } from "./ai/trust";

const TREND_ICON = { up: TrendingUp, flat: Minus, down: TrendingDown, unknown: Minus };
const TREND_TONE = { up: "text-emerald-300", flat: "text-slate-300", down: "text-rose-300", unknown: "text-muted-foreground" };

export function DailyReviewCard({
  userId,
  scheduleKey,
  access,
  signedIn,
  context,
  enabled = true,
}: {
  userId: string | null;
  scheduleKey: string;
  access: DashboardAccess;
  signedIn: boolean;
  context: string;
  enabled?: boolean;
}) {
  const { data, isFetching: loading, error, refresh, updatedText, refreshError } = useDashboardCard(
    "daily_review",
    signedIn && enabled ? userId : null,
    (id) => aiDailyReview({ context, expectedUserId: id }),
    scheduleKey,
    access,
  );

  if (!signedIn || !enabled) return null;

  return (
    <section className="rounded-[28px] border border-amber-400/25 bg-card/70 p-5 backdrop-blur">
      <header className="flex items-center justify-between">
        <div className="flex items-center gap-2">
          <span className="flex h-7 w-7 items-center justify-center rounded-full bg-amber-400/15 text-amber-300">
            <Sun className="h-3.5 w-3.5" />
          </span>
          <p className="text-[10px] font-semibold uppercase tracking-[0.25em] text-amber-300">Today's recap</p>
        </div>
        <button onClick={refresh} disabled={loading} aria-label="Refresh recap"
          className="flex h-8 w-8 items-center justify-center rounded-full bg-secondary/60 text-muted-foreground transition hover:text-foreground disabled:opacity-50 hit-area"
        >
          <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} />
        </button>
      </header>

      {!data && !loading && !error && (
        <p className="mt-3 text-sm text-muted-foreground">Tap refresh for today’s recap using your AI allowance.</p>
      )}
      {!data && loading && (
        <div className="mt-4 space-y-2">
          <div className="h-6 w-3/4 animate-pulse rounded bg-secondary" />
          <div className="h-4 w-full animate-pulse rounded bg-secondary/70" />
        </div>
      )}
      {error && !data && (
        <div className="mt-4 text-sm text-muted-foreground">
          <p>{error.message}</p>
          <button
            onClick={refresh}
            className="hit-area mt-2 text-sm font-semibold text-primary"
          >
            Try again
          </button>
        </div>
      )}

      {data && (updatedText || refreshError) && (
        <p className=" mt-2 break-words text-[11px] text-muted-foreground" aria-live="polite">
          {updatedText}
          {refreshError ? ` ${refreshError}` : ""}
        </p>
      )}
      {data && (() => {
        const TrendIcon = TREND_ICON[data.metrics.recoveryTrend];
        const trendTone = TREND_TONE[data.metrics.recoveryTrend];
        return (
          <div className="mt-3 space-y-3">
            <div className="flex items-start justify-between gap-3">
              <h3 className="text-lg font-semibold leading-snug" style={{ fontFamily: "var(--font-display)" }}>
                {data.headline}
              </h3>
              <WhyButton
                recommendationId={data.recommendationId}
                intent="daily_review"
                headline={data.headline}
                why={`Recovery trend: ${data.metrics.recoveryTrend}.`}
                expectedOutcome={data.tomorrowFocus}
              />
            </div>

            <div className="grid gap-2 sm:grid-cols-3">
              <div className="rounded-2xl border border-border/60 bg-background/40 p-3">
                <p className="text-[10px] font-semibold uppercase tracking-widest text-muted-foreground">Recovery trend</p>
                <p className={`mt-1 inline-flex items-center gap-1 text-sm font-semibold ${trendTone}`}>
                  <TrendIcon className="h-3.5 w-3.5" /> {data.metrics.recoveryTrend}
                </p>
              </div>
              {data.metrics.sleepRecoveredMin != null && (
                <div className="rounded-2xl border border-border/60 bg-background/40 p-3">
                  <p className="text-[10px] font-semibold uppercase tracking-widest text-muted-foreground">Sleep recovered</p>
                  <p className="mt-1 text-sm font-semibold">{data.metrics.sleepRecoveredMin} min</p>
                </div>
              )}
              {data.metrics.readinessDelta != null && (
                <div className="rounded-2xl border border-border/60 bg-background/40 p-3">
                  <p className="text-[10px] font-semibold uppercase tracking-widest text-muted-foreground">Readiness Δ</p>
                  <p className="mt-1 text-sm font-semibold">{data.metrics.readinessDelta > 0 ? "+" : ""}{data.metrics.readinessDelta}</p>
                </div>
              )}
            </div>

            {data.wins.length > 0 && (
              <div>
                <p className="text-[10px] font-semibold uppercase tracking-widest text-emerald-300">What helped</p>
                <ul className="mt-1 space-y-1">
                  {data.wins.map((w, i) => (
                    <li key={i} className="flex items-start gap-2 text-sm">
                      <CheckCircle2 className="mt-0.5 h-3.5 w-3.5 shrink-0 text-emerald-300" />
                      <span>{w}</span>
                    </li>
                  ))}
                </ul>
              </div>
            )}
            {data.drains.length > 0 && (
              <div>
                <p className="text-[10px] font-semibold uppercase tracking-widest text-rose-300">What drained</p>
                <ul className="mt-1 space-y-1">
                  {data.drains.map((w, i) => (
                    <li key={i} className="flex items-start gap-2 text-sm">
                      <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-rose-300" />
                      <span>{w}</span>
                    </li>
                  ))}
                </ul>
              </div>
            )}

            <div className="rounded-2xl border border-primary/25 bg-primary/5 p-3">
              <p className="inline-flex items-center gap-1.5 text-[10px] font-semibold uppercase tracking-widest text-primary">
                <Target className="h-3 w-3" /> Tomorrow's small focus
              </p>
              <p className="mt-1 text-sm">{data.tomorrowFocus}</p>
            </div>

            <RecommendationActions
              recommendationId={data.recommendationId}
              signedIn={signedIn}
              size="sm"
              className="mt-3"
            />
            <FeedbackChips recommendationId={data.recommendationId} signedIn={signedIn} />
          </div>
        );
      })()}
    </section>
  );
}
