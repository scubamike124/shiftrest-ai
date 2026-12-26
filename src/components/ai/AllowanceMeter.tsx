import { allowanceNotice, meterView } from "@/lib/ai/allowance";
import { useAIAllowance } from "@/hooks/use-ai-allowance";
import { useSession } from "@/hooks/use-session";

/**
 * Compact read-only AI allowance meter. The number is always the server's
 * (ai_remaining over the rolling 24 h window); while it is being re-read the
 * meter says "checking" instead of showing an old figure.
 */
export function AllowanceMeter({
  className = "",
  poll = false,
  line = false,
}: {
  className?: string;
  poll?: boolean;
  /** One small line without the bar. */
  line?: boolean;
}) {
  const { session } = useSession();
  const userId = session?.user?.id ?? null;
  const view = useAIAllowance(userId, { pollMs: poll ? 60_000 : undefined });
  if (!userId) return null;
  const m = meterView(view);
  if (line)
    return (
      <p
        data-allowance-meter
        aria-live="polite"
        className={`break-words text-xs text-muted-foreground ${className}`}
      >
        {m.tone === "neutral" ? m.label : `${m.label}. ${m.detail}`}
      </p>
    );
  const bar = m.tone === "low" ? "bg-amber" : m.tone === "empty" ? "bg-muted-foreground/60" : "bg-primary";
  return (
    <div
      data-allowance-meter
      className={`min-w-0 rounded-xl border border-border/60 bg-card px-3 py-2.5 ${className}`}
    >
      <p className="break-words text-sm font-medium" aria-live="polite">
        {m.label}
      </p>
      {m.percent !== null && (
        <div
          role="progressbar"
          aria-label="AI allowance remaining"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={m.percent}
          className="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-secondary"
        >
          <div className={`h-full rounded-full ${bar}`} style={{ width: `${m.percent}%` }} />
        </div>
      )}
      {m.detail && <p className="mt-1.5 break-words text-xs text-muted-foreground">{m.detail}</p>}
    </div>
  );
}

/** The Companion's line: nothing at all until the allowance is nearly or fully used up. */
export function AllowanceNotice() {
  const { session } = useSession();
  const userId = session?.user?.id ?? null;
  // Always read, also while nothing is shown: the page takes the account's role from here too.
  const line = allowanceNotice(useAIAllowance(userId, { pollMs: 60_000 }));
  if (!userId || !line) return null;
  return (
    <p role="status" className="mb-2 break-words text-center text-xs text-muted-foreground">
      {line}
    </p>
  );
}
