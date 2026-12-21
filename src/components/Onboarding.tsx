import { useEffect, useRef, useState } from "react";
import { ShieldCheck } from "lucide-react";
import * as DialogPrimitive from "@radix-ui/react-dialog";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { Checkbox } from "@/components/ui/checkbox";
import { DEFAULT_PREFS, fetchPrefs, markOnboarded, savePrefs } from "@/lib/prefs";
import { recordAcceptanceFn } from "@/lib/legal/consent.functions";
import { toast } from "sonner";
import { DebugHUD } from "@/components/companion/DebugHUD";
import { useSession } from "@/hooks/use-session";
import { useAIConsent } from "@/lib/ai/consent-client";

const ACK_ITEMS = [
  { key: "ai", label: "AI suggestions may be inaccurate, incomplete, or outdated. I will review before acting." },
  { key: "medical", label: "RestPilot AI is not medical advice and does not diagnose or treat any condition." },
  { key: "emergency", label: "RestPilot is not an emergency service. I will call 911 or local emergency services in an emergency." },
  { key: "companion", label: "Companion mode is optional and I can disable it anytime." },
  { key: "safe", label: "I am responsible for safe use, including for driving and other safety-sensitive tasks." },
  { key: "review", label: "I will review AI-generated content before relying on it." },
] as const;

const ONBOARDING_DOCS = ["terms", "privacy", "disclaimers", "safety", "electronic-consent"];

export function Onboarding() {
  const queryClient = useQueryClient();
  const { session, ready: sessionReady, hasSession, hasAccessToken } = useSession();
  const uid = session?.user?.id ?? null;
  useEffect(() => {
    setDismissed(false);
    setAcks({});
    setNameDraft("");
  }, [uid]);
  const { data: prefs, isSuccess, isFetched } = useQuery({
    queryKey: ["prefs"],
    queryFn: fetchPrefs,
    initialData: DEFAULT_PREFS,
    enabled: sessionReady && hasSession && hasAccessToken,
  });
  const [dismissed, setDismissed] = useState(false);
  const [acks, setAcks] = useState<Record<string, boolean>>({});
  const [busy, setBusy] = useState(false);
  const [nameDraft, setNameDraft] = useState("");
  useEffect(() => {
    if (prefs?.preferredName) setNameDraft(prefs.preferredName);
  }, [prefs?.preferredName]);

  const [ready, setReady] = useState(false);
  useEffect(() => {
    setReady(true);
  }, []);
  // The AI consent dialog is a second modal layer. When it closes, focus falls
  // back to <body>; hand it back to the onboarding dialog.
  const contentRef = useRef<HTMLDivElement | null>(null);
  const { dialogOpen: aiConsentOpen } = useAIConsent();
  const wasAIConsentOpen = useRef(false);
  useEffect(() => {
    if (wasAIConsentOpen.current && !aiConsentOpen) {
      const el = contentRef.current?.querySelector<HTMLElement>("input, button:not([disabled])");
      el?.focus();
    }
    wasAIConsentOpen.current = aiConsentOpen;
  }, [aiConsentOpen]);

  const authOk = sessionReady && hasSession && hasAccessToken;
  // `initialData` makes isSuccess true before any real fetch, which flashed the
  // consent step at already-onboarded users on a slow connection. Wait for a
  // real response (isFetched) before deciding.
  const open = ready && authOk && isSuccess && isFetched && !prefs.onboarded && !dismissed;
  if (!open) return null;

  const trimmedName = nameDraft.trim();
  const allAcked = ACK_ITEMS.every((i) => acks[i.key]);

  async function finish() {
    if (!allAcked || busy) return;
    if (!sessionReady || !hasSession || !hasAccessToken) {
      toast.info("Please sign in before continuing.");
      return;
    }
    setBusy(true);
    try {
      if (trimmedName && trimmedName !== prefs.preferredName) {
        await savePrefs({ preferredName: trimmedName });
      }
      await recordAcceptanceFn({
        data: {
          documents: ONBOARDING_DOCS,
          source: "onboarding",
          flags: { onboarding_ack: new Date().toISOString() },
        },
      });
      await markOnboarded();
      await queryClient.invalidateQueries({ queryKey: ["prefs"] });
      setDismissed(true);
    } catch (err) {
      console.error("onboarding finish failed", err);
      const msg = err instanceof Error && err.message ? err.message : "Couldn't save. Please try again.";
      toast.error(msg);
    } finally {
      setBusy(false);
    }
  }

  return (
    <DialogPrimitive.Root open>
    <DialogPrimitive.Portal>
    <DialogPrimitive.Content
      ref={contentRef}
      onOpenAutoFocus={(event) => { event.preventDefault(); contentRef.current?.focus(); }}
      aria-describedby={undefined}
      onEscapeKeyDown={(e) => e.preventDefault()}
      onPointerDownOutside={(e) => e.preventDefault()}
      onInteractOutside={(e) => e.preventDefault()}
      className="fixed inset-0 z-[60] flex max-h-[100dvh] flex-col pt-[env(safe-area-inset-top)] bg-background/95 backdrop-blur-2xl"
    >
      <div className="min-h-0 flex-1 overflow-y-auto">
      <div className="flex min-h-full flex-col items-center justify-center px-6 py-4 text-center">
          <div className="w-full max-w-md text-left">
            <div className="flex items-center gap-2 text-primary">
              <ShieldCheck className="h-6 w-6" />
              <DialogPrimitive.Title className="text-xl font-semibold">Before we start</DialogPrimitive.Title>
            </div>
            <label className="mt-4 block text-sm">
              First name (optional)
              <input
                value={nameDraft}
                onChange={(e) => setNameDraft(e.target.value)}
                autoComplete="given-name"
                maxLength={40}
                className="mt-1 h-11 w-full rounded-xl border border-border bg-input px-3 text-base"
              />
            </label>
            <p className="mt-4 text-sm text-muted-foreground">Please confirm each item to continue.</p>
            <ul className="mt-4 space-y-2">
              {ACK_ITEMS.map((it) => (
                <li key={it.key}>
                  <label className="flex cursor-pointer items-start gap-2 rounded-xl border border-border bg-card/40 p-3 text-xs leading-relaxed">
                    <Checkbox
                      checked={!!acks[it.key]}
                      onCheckedChange={(v) =>
                        setAcks((a) => ({ ...a, [it.key]: v === true }))
                      }
                      className="mt-0.5"
                    />
                    <span>{it.label}</span>
                  </label>
                </li>
              ))}
            </ul>
            <p className="mt-3 text-[10px] text-muted-foreground/70">
              See the{" "}
              <Link to="/legal/disclaimers" className="text-primary underline">Disclaimers</Link>,{" "}
              <Link to="/safety" className="text-primary underline">Safety Center</Link>, and{" "}
              <Link to="/legal/privacy" className="text-primary underline">Privacy Policy</Link>.
            </p>
          </div>
      </div>
      </div>

      <div className="flex shrink-0 flex-col gap-4 px-6 pb-[calc(env(safe-area-inset-bottom)+1.5rem)]">
        <button
          onClick={finish}
          disabled={busy || !allAcked}
          className="flex h-14 w-full items-center justify-center gap-2 rounded-2xl bg-primary text-base font-semibold text-primary-foreground shadow-[var(--shadow-glow)] active:scale-[0.99] disabled:opacity-50"
        >
          {busy ? "Saving…" : "I agree and continue"}
        </button>
      </div>


      <DebugHUD
        signedIn={sessionReady ? hasSession : null}
        companionOn={false}
        prefsLoaded={isSuccess}
        micState="not-mounted"
        voiceStatus="not-mounted"
        orbState="onboarding"
        greetShown={false}
      />
    </DialogPrimitive.Content>
    </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  );
}
