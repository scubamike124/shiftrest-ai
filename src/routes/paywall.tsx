import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import { lazy, Suspense, useEffect, useRef, useState } from "react";
import { Check, Sparkles, ShieldCheck } from "lucide-react";
import { DISCLAIMER } from "@/lib/shifts";
import { restorePurchases } from "@/lib/subscription";
import { supabase } from "@/integrations/supabase/client";
import { getStripe, getStripeEnvironment, isPaymentsConfigured } from "@/lib/stripe";
import { createCheckoutSession } from "@/lib/billing.functions";
import { toast } from "sonner";
import { RenewalDisclosure } from "@/components/legal/RenewalDisclosure";
import { AppSubscriptionScreen } from "@/components/subscription/AppSubscriptionScreen";
import { isNativeApp, useIsNativeApp, useWebOnlyAfterMount } from "@/lib/native-app";
import { ALWAYS_FREE } from "@/lib/entitlements/access-copy";
import { PLAN_RETURN_KEY, planReturn } from "@/lib/entitlements/plan-navigation";
import { FreeAccessLine } from "@/components/subscription/FreeAccess";
import { APP_ONLY_PURCHASE_NOTE, webCheckoutEnabled } from "@/lib/billing-flags";

// Stripe's React wrappers ship ~50–70 kB min+gz. Split them into an async
// chunk so the paywall's plan-selection UI paints without paying that cost.
const EmbeddedCheckoutView = lazy(async () => {
  const mod = await import("@stripe/react-stripe-js");
  return {
    default: function EmbeddedCheckoutView({ clientSecret }: { clientSecret: string }) {
      return (
        <mod.EmbeddedCheckoutProvider
          stripe={getStripe()}
          options={{ fetchClientSecret: async () => clientSecret }}
        >
          <mod.EmbeddedCheckout />
        </mod.EmbeddedCheckoutProvider>
      );
    },
  };
});

export const Route = createFileRoute("/paywall")({
  head: () => ({
    meta: [
      { title: "RestPilot Premium — Unlock the AI Sleep Coach" },
      {
        name: "description",
        content:
          "The AI sleep coach, spoken answers and live voice conversations, with a larger allowance. Monthly or yearly.",
      },
    ],
  }),
  // Where to go back to after buying: the feature that led here.
  validateSearch: (search: Record<string, unknown>): { from?: string } => {
    const from = planReturn(search.from);
    return from ? { from } : {};
  },
  component: Paywall,
});

const PERKS = [
  { title: "AI sleep coach", desc: "Ask whenever a shift throws you off. It knows your schedule, and remembers only what you allow." },
  { title: "Spoken answers and live voice", desc: "Talk instead of typing, and hear your brief." },
  { title: "AI brief, insights and shift-swap advice", desc: "Made from your own shifts and sleep." },
  { title: "Larger AI allowance", desc: "Much more than the free 24 hours include, within fair-use limits." },
];

// Lifetime was discontinued for new customers (Nov 14 2026); only recurring
// plans can be selected. Existing lifetime members keep their access.
type PurchasableTier = "monthly" | "annual";
const PRICE_IDS: Record<PurchasableTier, string> = {
  monthly: "restpilot_monthly",
  annual: "restpilot_annual",
};

function Paywall() {
  const navigate = useNavigate();
  const [selectedTier, setSelectedTier] = useState<PurchasableTier>("annual");
  const [loading, setLoading] = useState(false);
  const [clientSecret, setClientSecret] = useState<string | null>(null);
  const autoResumedRef = useRef(false);
  const inNativeApp = useIsNativeApp();
  const showWebPlans = useWebOnlyAfterMount();
  // New purchases moved to the App Store (owner decision, Nov 15 2026). Off by
  // default: plan information only, no checkout or trial button.
  const checkoutOn = webCheckoutEnabled();

  async function startCheckout(tier: PurchasableTier) {
    // Never start a website purchase inside the iPhone app (Guideline 3.1.1).
    if (isNativeApp()) return;
    if (!webCheckoutEnabled()) return;
    if (!isPaymentsConfigured()) {
      toast.error("Payments aren't configured for this build yet.");
      return;
    }
    // After Stripe the profile page confirms Premium, then goes on to this place.
    const from = planReturn(new URLSearchParams(window.location.search).get("from"));
    if (from) sessionStorage.setItem(PLAN_RETURN_KEY, from);
    else sessionStorage.removeItem(PLAN_RETURN_KEY);
    setLoading(true);
    try {
      const { data } = await supabase.auth.getSession();
      if (!data.session) {
        // Persist the intent so we can resume checkout after the user signs in.
        sessionStorage.setItem("restpilot_pending_checkout", tier);
        toast.info("Sign in to continue to checkout.");
        navigate({ to: "/auth", search: { return: window.location.pathname + window.location.search } as never });
        return;
      }
      const result = await createCheckoutSession({
        data: {
          priceId: PRICE_IDS[tier],
          environment: getStripeEnvironment(),
          returnUrl: `${window.location.origin}/profile?checkout=success&session_id={CHECKOUT_SESSION_ID}`,
        },
      });
      if ("error" in result) throw new Error(result.error);
      if (!result.clientSecret) throw new Error("Checkout could not be started.");
      setClientSecret(result.clientSecret);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "We couldn't open checkout. Please try again.");
    } finally {
      setLoading(false);
    }
  }

  async function handleCheckout() {
    return startCheckout(selectedTier);
  }

  // Resume checkout automatically when the user returns to /paywall signed in
  // with a pending intent (e.g. after a sign-in detour).
  useEffect(() => {
    if (autoResumedRef.current) return;
    const stored = sessionStorage.getItem("restpilot_pending_checkout");
    if (!stored) return;
    autoResumedRef.current = true;
    sessionStorage.removeItem("restpilot_pending_checkout");
    if (isNativeApp()) return; // drop a saved checkout intent inside the app
    if (!webCheckoutEnabled()) return; // website checkout is off: drop it too
    // Ignore a stale "lifetime" (or any unknown) intent saved before Nov 14.
    if (stored !== "monthly" && stored !== "annual") return;
    const pending: PurchasableTier = stored;
    supabase.auth.getSession().then(({ data }) => {
      if (!data.session) return;
      setSelectedTier(pending);
      void startCheckout(pending);
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);


  async function handleRestore() {
    setLoading(true);
    try {
      const state = await restorePurchases();
      toast.success(
        state.isPremium
          ? `Premium restored (${state.tier}).`
          : "No active subscription found on this account.",
      );
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "We couldn't restore your purchases.");
    } finally {
      setLoading(false);
    }
  }

  // In the app: App Store paywall when IAP is set up, else the neutral notice.
  if (inNativeApp) return <AppSubscriptionScreen />;
  // The native signal is initially false during hydration. Keep that first frame neutral.
  if (!showWebPlans) return <p role="status" className="px-5 py-16 text-center">Loading…</p>;

  if (clientSecret) {
    return (
      <main className="flex flex-col px-5 pt-12 pb-6">
        <button
          onClick={() => setClientSecret(null)}
          className="mb-4 self-start text-xs font-medium text-primary underline"
        >
          ← Back to plans
        </button>
        <Suspense fallback={<div className="h-40 animate-pulse rounded-2xl bg-card/60" aria-label="Loading secure checkout" />}>
          <EmbeddedCheckoutView clientSecret={clientSecret} />
        </Suspense>
      </main>
    );
  }

  const ctaLabel = loading ? "Please wait…" : selectedTier === "annual" ? "Subscribe for $49.99 a year" : "Subscribe for $7.99 a month";

  return (
    <main className="flex flex-col px-5 pt-12 pb-6">
      <div className="rounded-3xl border border-primary/30 bg-[image:var(--gradient-hero)] p-6 shadow-[var(--shadow-glow)]">
        <span className="inline-flex items-center gap-1.5 rounded-full bg-primary/15 px-3 py-1 text-[10px] font-semibold uppercase tracking-widest text-primary">
          <Sparkles className="h-3 w-3" /> Premium
        </span>
        <h1 className="mt-4 text-3xl font-bold leading-tight">
          Sleep like the sun never moved.
        </h1>
        <p className="mt-2 text-sm text-muted-foreground">
          RestPilot Premium keeps the AI sleep coach, spoken answers and live voice conversations
          open, with a larger allowance.
        </p>
        <FreeAccessLine className="mt-2 text-sm text-muted-foreground" />
      </div>

      <ul className="mt-6 flex flex-col gap-3">
        {PERKS.map((p) => (
          <li
            key={p.title}
            className="flex items-start gap-3 rounded-2xl border border-border bg-card p-4"
          >
            <span className="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-primary/15 text-primary">
              <Check className="h-4 w-4" />
            </span>
            <div>
              <p className="text-sm font-semibold">{p.title}</p>
              <p className="mt-0.5 text-xs text-muted-foreground">{p.desc}</p>
            </div>
          </li>
        ))}
      </ul>
      <p className="mt-3 text-xs text-muted-foreground">Without Premium: {ALWAYS_FREE}</p>

      <Link
        to="/science"
        className="mt-3 inline-flex items-center gap-1.5 self-start rounded-full border border-primary/30 bg-primary/5 px-3 py-1 text-[11px] font-medium text-primary hover:bg-primary/10"
      >
        <ShieldCheck className="h-3 w-3" /> Backed by circadian & shift-work research
      </Link>



      <div className="mt-6 flex flex-col gap-3">
        <PlanCard
          label="Monthly"
          price="$7.99"
          sub="per month"
          selected={checkoutOn && selectedTier === "monthly"}
          onSelect={checkoutOn ? () => setSelectedTier("monthly") : undefined}
          perks={["AI sleep coach with memory", "Spoken answers and live voice", "Larger AI allowance"]}
        />
        <PlanCard
          label="Annual"
          price="$49.99"
          sub="per year · save 48%"
          highlighted
          badge="Most popular"
          selected={checkoutOn && selectedTier === "annual"}
          onSelect={checkoutOn ? () => setSelectedTier("annual") : undefined}
          perks={["Everything in Monthly", "One payment a year"]}
        />
      </div>

      {checkoutOn ? (
        <>
          <div className="mt-4">
            <RenewalDisclosure />
          </div>

          <button
            onClick={handleCheckout}
            disabled={loading}
            className="mt-5 h-14 w-full rounded-2xl bg-primary text-base font-semibold text-primary-foreground shadow-[var(--shadow-glow)] active:scale-[0.99] disabled:opacity-60"
          >
            {ctaLabel}
          </button>

          <p className="mt-2 text-center text-[11px] text-muted-foreground">
            Charged today, then every period until you cancel
          </p>

          <div className="mt-4 flex flex-col items-center gap-1.5 text-[10px] text-muted-foreground">
            <span className="inline-flex items-center gap-1.5">
              <ShieldCheck className="h-3 w-3" /> Secure checkout powered by Stripe
            </span>
            <span className="tracking-wide">Visa · Mastercard · American Express · Apple Pay · Google Pay</span>
          </div>
        </>
      ) : (
        <div
          data-testid="web-checkout-off"
          className="mt-5 rounded-2xl border border-primary/30 bg-primary/5 p-4 text-sm"
        >
          <p className="font-semibold">{APP_ONLY_PURCHASE_NOTE}</p>
          <p className="mt-1 text-xs text-muted-foreground">
            Already subscribed on the website? Your plan keeps working. Manage or cancel it from
            your{" "}
            <Link to="/profile" className="text-primary underline">
              Profile
            </Link>
            .
          </p>
        </div>
      )}

      <div className="mt-4 rounded-2xl border border-border bg-card/60 p-3 text-[10px] leading-relaxed text-muted-foreground">
        <p>
          Subscriptions renew automatically at the listed price unless
          canceled before the renewal date. You can manage or cancel your
          plan anytime from your account settings. See the{" "}
          <Link to="/legal/terms" className="text-primary underline">Terms</Link>{" "}
          for full details.
        </p>
        <div className="mt-2 flex flex-wrap gap-x-3 gap-y-1">
          <Link to="/legal/terms" className="text-primary underline">
            Terms
          </Link>
          <Link to="/legal/privacy" className="text-primary underline">
            Privacy
          </Link>
          <Link to="/legal/subscription" className="text-primary underline">
            Subscription Terms
          </Link>
          <Link
            to="/legal/subscription"
            hash="refunds"
            className="text-primary underline"
          >
            Refunds
          </Link>
          <button
            type="button"
            onClick={handleRestore}
            disabled={loading}
            className="text-primary underline disabled:opacity-60"
          >
            Restore purchases
          </button>
        </div>
      </div>

      <Link
        to="/dashboard"
        className="mt-3 text-center text-xs font-medium text-muted-foreground underline-offset-4 hover:underline"
      >
        Maybe later
      </Link>

      <p className="mt-6 text-[10px] leading-relaxed text-muted-foreground/70">{DISCLAIMER}</p>
    </main>
  );
}

function PlanCard({
  label,
  price,
  sub,
  highlighted,
  elite,
  badge,
  perks,
  selected,
  onSelect,
}: {
  label: string;
  price: string;
  sub: string;
  highlighted?: boolean;
  elite?: boolean;
  badge?: string;
  perks?: string[];
  selected?: boolean;
  onSelect?: () => void;
}) {
  const tone = elite
    ? "border-amber/50 bg-amber/5"
    : highlighted
      ? "border-primary bg-primary/10"
      : "border-border bg-card";
  const ring = selected ? "ring-2 ring-primary ring-offset-2 ring-offset-background" : "";
  const badgeTone = elite ? "bg-amber/20 text-amber" : "bg-primary/20 text-primary";
  const className = `relative w-full rounded-2xl border p-4 text-left transition ${tone} ${ring}`;
  const content = (
    <>
      {badge && (
        <span
          className={`absolute -top-2 right-4 rounded-full px-2 py-0.5 text-[9px] font-semibold uppercase tracking-widest ${badgeTone}`}
        >
          {badge}
        </span>
      )}
      <div className="flex items-baseline justify-between gap-3">
        <p className="text-xs uppercase tracking-widest text-muted-foreground">{label}</p>
        <div className="text-right">
          <p className="text-2xl font-bold leading-none">{price}</p>
          <p className="mt-1 text-[10px] text-muted-foreground">{sub}</p>
        </div>
      </div>
      {perks && perks.length > 0 && (
        <ul className="mt-3 flex flex-col gap-1.5">
          {perks.map((p) => (
            <li key={p} className="flex items-start gap-2 text-[11px] text-muted-foreground">
              <Check className={`mt-0.5 h-3 w-3 shrink-0 ${elite ? "text-amber" : "text-primary"}`} />
              <span>{p}</span>
            </li>
          ))}
        </ul>
      )}
    </>
  );
  // Information only (no onSelect) when website checkout is off.
  if (!onSelect) return <div className={className}>{content}</div>;
  return (
    <button type="button" onClick={onSelect} aria-pressed={!!selected} className={className}>
      {content}
    </button>
  );
}
