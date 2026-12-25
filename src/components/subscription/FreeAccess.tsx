// What a signed-in person sees of the 24 hours of free access: the note that starts them, and one quiet line while
// they run. Nothing pops up when they end; a closed feature says so and leads to the plans.
import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet";
import { refreshAIAllowance } from "@/hooks/use-ai-allowance";
import {
  FREE_ACCESS_NOTE as NOTE,
  OPEN_FREE_ACCESS_MESSAGES,
  freeAccessLine,
} from "@/lib/entitlements/access-copy";
import { getMyAccess, startMyFreeAccess } from "@/lib/entitlements/app-access.functions";

export const MY_ACCESS = ["my-access"] as const;
/** The server's answer; undefined while unknown, null when the feature is not set up. */
export function useMyAccess() {
  return useQuery({
    queryKey: MY_ACCESS,
    queryFn: () => getMyAccess(),
    staleTime: 5 * 60_000,
    retry: 1,
  }).data;
}

/** "Full access, free until Saturday at 3:40 PM." Nothing in every other state. */
export function FreeAccessLine({
  className = "text-xs text-muted-foreground",
}: {
  className?: string;
}) {
  const access = useMyAccess();
  if (access?.state !== "free" || Date.parse(access.endsAt) <= Date.now()) return null;
  return (
    <p data-testid="free-access-line" className={className}>
      {freeAccessLine(access.endsAt)}
    </p>
  );
}

function Start({ onStarted, onLater }: { onStarted?: () => void; onLater: () => void }) {
  const queryClient = useQueryClient();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  async function start() {
    if (busy) return;
    setBusy(true);
    setError(null);
    const answer = await startMyFreeAccess().catch(() => ({
      error: OPEN_FREE_ACCESS_MESSAGES.failed,
    }));
    setBusy(false);
    if ("error" in answer) return setError(answer.error);
    queryClient.setQueryData(MY_ACCESS, answer.access);
    void refreshAIAllowance();
    if (answer.access.state === "free") toast.success(freeAccessLine(answer.access.endsAt));
    onStarted?.();
  }
  return (
    <>
      <p className="mt-2 text-sm text-muted-foreground">{NOTE.nothingCharged}</p>
      <p className="mt-2 text-sm text-muted-foreground">Afterwards: {NOTE.afterwards}</p>
      {error && (
        <p role="alert" className="mt-3 text-sm">
          {error}
        </p>
      )}
      <div className="mt-4 flex flex-wrap items-center gap-3">
        <button
          type="button"
          onClick={() => void start()}
          disabled={busy}
          className="min-h-11 rounded-full bg-primary px-5 text-sm font-semibold text-primary-foreground disabled:opacity-60"
        >
          {busy ? "Starting…" : NOTE.start}
        </button>
        <button
          type="button"
          onClick={onLater}
          className="min-h-11 px-2 text-sm font-medium text-muted-foreground"
        >
          {NOTE.later}
        </button>
      </div>
    </>
  );
}

let putAway = false; // until the app is opened again; a closed feature offers it at any time

/** On Home, for someone who has not had the 24 hours. */
export function FreeAccessNote() {
  const access = useMyAccess();
  const [hidden, setHidden] = useState(putAway);
  if (hidden || access?.state !== "none" || access.reason !== "not_started") return null;
  return (
    <section
      aria-label={NOTE.title}
      data-testid="free-access-note"
      className="rounded-2xl border border-primary/30 bg-primary/10 p-5"
    >
      <h2 className="text-base font-semibold">{NOTE.title}</h2>
      <p className="mt-1 text-sm text-muted-foreground">{NOTE.includes}</p>
      <Start
        onLater={() => {
          putAway = true;
          setHidden(true);
        }}
      />
    </section>
  );
}

/** The same note over the feature someone just tried. */
export function FreeAccessSheet({ open, onClose }: { open: boolean; onClose: () => void }) {
  return (
    <Sheet open={open} onOpenChange={(next) => !next && onClose()}>
      <SheetContent
        side="bottom"
        className="mx-auto max-h-[90dvh] max-w-lg overflow-y-auto rounded-t-3xl border-border bg-card pb-5"
      >
        <SheetHeader className="text-left">
          <SheetTitle className="text-xl">{NOTE.title}</SheetTitle>
          <SheetDescription className="text-sm text-muted-foreground">
            {NOTE.includes}
          </SheetDescription>
        </SheetHeader>
        <Start onStarted={onClose} onLater={onClose} />
      </SheetContent>
    </Sheet>
  );
}
