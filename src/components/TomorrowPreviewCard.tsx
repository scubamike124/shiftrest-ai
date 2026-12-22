import { useDashboardCard, type DashboardAccess } from "@/lib/dashboard-ai";
import { CalendarClock, RefreshCw, Sparkles, Moon, Sun, Coffee, Bed, Car, Heart, Bell } from "lucide-react";
import { aiTomorrowPreview, type TomorrowPreviewBlock } from "@/lib/ai-client";
import { FeedbackChips } from "./FeedbackChips";
import { ConfidenceBadge, RecommendationActions, WhyButton } from "./ai/trust";

const KIND_ICON: Record<TomorrowPreviewBlock["kind"], typeof Bed> = {
  sleep: Bed,
  alarm: Bell,
  light: Sun,
  caffeine: Coffee,
  commute: Car,
  winddown: Moon,
  recovery: Heart,
};

export function TomorrowPreviewCard({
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
    "tomorrow_preview",
    signedIn && enabled ? userId : null,
    (id) => aiTomorrowPreview({ context, expectedUserId: id }),
    scheduleKey,
    access,
  );

  if (!signedIn || !enabled) return null;

  return (
    <section className="rounded-[28px] border border-indigo-glow/25 bg-card/70 p-5 backdrop-blur">
      <header className="flex items-center justify-between">
        <div className="flex items-center gap-2">
          <span className="flex h-7 w-7 items-center justify-center rounded-full bg-indigo-glow/15 text-indigo-glow">
            <CalendarClock className="h-3.5 w-3.5" />
          </span>
          <p className="text-[10px] font-semibold uppercase tracking-[0.25em] text-indigo-glow">
            Tomorrow, already planned
          </p>
        </div>
        <button
          onClick={refresh}
          disabled={loading}
          aria-label="Refresh tomorrow"
          className="flex h-8 w-8 items-center justify-center rounded-full bg-secondary/60 text-muted-foreground transition hover:text-foreground disabled:opacity-50 hit-area"
        >
          <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} />
        </button>
      </header>

      {!data && !loading && !error && (
        <p className="mt-3 text-sm text-muted-foreground">Tap refresh for tomorrow’s preview using your AI allowance.</p>
      )}
      {!data && loading && (
        <div className="mt-4 space-y-2">
          <div className="h-6 w-3/4 animate-pulse rounded bg-secondary" />
          <div className="h-4 w-full animate-pulse rounded bg-secondary/70" />
          <div className="h-16 w-full animate-pulse rounded-xl bg-secondary/60" />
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
      {data && (
        <div className="mt-3 space-y-3">
          <div className="flex flex-wrap items-center gap-2">
            <span className="inline-flex items-center gap-1 rounded-full bg-primary/15 px-2.5 py-0.5 text-[10px] font-bold uppercase tracking-widest text-primary">
              <Sparkles className="h-3 w-3" /> Plan ready
            </span>
            {data.confidence && <ConfidenceBadge value={data.confidence} />}
            <WhyButton
              className="ml-auto"
              recommendationId={data.recommendationId}
              intent="tomorrow_preview"
              headline={data.headline}
              why={data.summary}
              confidence={data.confidence}
            />
          </div>
          <h3 className="text-lg font-semibold leading-snug" style={{ fontFamily: "var(--font-display)" }}>
            {data.headline}
          </h3>
          <p className="text-sm leading-snug text-muted-foreground">{data.summary}</p>

          <ul className="mt-2 space-y-2">
            {data.blocks.map((b, i) => {
              const Icon = KIND_ICON[b.kind] ?? Bed;
              return (
                <li key={i} className="flex gap-3 rounded-2xl border border-border/60 bg-background/40 p-3">
                  <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-primary/10 text-primary">
                    <Icon className="h-4 w-4" />
                  </span>
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-baseline justify-between gap-2">
                      <p className="text-sm font-semibold">{b.title}</p>
                      <p className="text-xs text-muted-foreground">{b.when}</p>
                    </div>
                    <p className="mt-0.5 text-xs leading-snug text-muted-foreground">{b.detail}</p>
                  </div>
                </li>
              );
            })}
          </ul>

          <RecommendationActions
            recommendationId={data.recommendationId}
            signedIn={signedIn}
            size="sm"
            className="mt-3"
          />
          <FeedbackChips recommendationId={data.recommendationId} signedIn={signedIn} />
        </div>
      )}
    </section>
  );
}
