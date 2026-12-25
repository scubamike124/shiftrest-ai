import { createFileRoute, Link } from "@tanstack/react-router";
import { Check } from "lucide-react";
import { AppSubscriptionScreen } from "@/components/subscription/AppSubscriptionScreen";
import { useIsNativeApp, useWebOnlyAfterMount } from "@/lib/native-app";
import { FREE_START, PLAN_TABLE, VOICE_OFFER_TITLE } from "@/lib/entitlements/access-copy";
import { APP_ONLY_PURCHASE_NOTE, webCheckoutEnabled } from "@/lib/billing-flags";

export const Route = createFileRoute("/pricing")({
  head: () => ({
    meta: [
      { title: "Pricing — RestPilot AI" },
      {
        name: "description",
        content:
          "Simple monthly and annual plans for the AI rest platform built for shift workers.",
      },
      { property: "og:title", content: "Pricing — RestPilot AI" },
      {
        property: "og:description",
        content:
          "Simple monthly and annual plans for the AI rest platform built for shift workers.",
      },
      { property: "og:url", content: "https://restpilotai.com/pricing" },
      { name: "twitter:title", content: "Pricing — RestPilot AI" },
      {
        name: "twitter:description",
        content:
          "Simple monthly and annual plans for the AI rest platform built for shift workers.",
      },
    ],
    links: [{ rel: "canonical", href: "https://restpilotai.com/pricing" }],
  }),
  component: Pricing,
});

const tiers = [
  {
    name: "Monthly",
    price: "$7.99",
    cadence: "/ month",
    note: "Cancel anytime",
    perks: ["AI sleep coach with memory", VOICE_OFFER_TITLE, "Larger AI allowance"],
    featured: false,
  },
  {
    name: "Annual",
    price: "$49.99",
    cadence: "/ year",
    note: "Save 48% vs monthly",
    perks: ["Everything in Monthly", "One payment a year"],
    featured: true,
  },
];

function Pricing() {
  const showWebPlans = useWebOnlyAfterMount();
  // Inside the iPhone app: no website prices or purchase links (Guideline
  // 3.1.1); the App Store paywall when IAP is set up, else the neutral notice.
  if (useIsNativeApp()) return <AppSubscriptionScreen />;
  // The native signal is initially false during hydration. Keep that first frame neutral.
  if (!showWebPlans) return <p role="status" className="px-5 py-16 text-center">Loading…</p>;
  // New purchases moved to the App Store (owner decision, Nov 15 2026): with
  // website checkout off (the default) the plans are information only.
  const checkoutOn = webCheckoutEnabled();
  return (
    <div>
      <section className="relative isolate py-20 lg:py-28">
        <div
          className="pointer-events-none absolute inset-0 -z-10"
          style={{ background: "var(--gradient-hero)" }}
        />
        <div className="mx-auto w-full max-w-7xl px-5 text-center lg:px-10">
          <p className="text-[11px] font-semibold uppercase tracking-[0.25em] text-indigo-glow">
            Pricing
          </p>
          <h1
            className="mt-3 text-5xl leading-tight tracking-tight lg:text-6xl"
            style={{ fontFamily: "var(--font-display)" }}
          >
            One platform. <span className="italic text-indigo-glow">Two ways to start.</span>
          </h1>
          <p className="mx-auto mt-5 max-w-xl text-base text-muted-foreground">
            {checkoutOn
              ? "Cancel anytime. Billed securely through Stripe. Both plans include the same features."
              : `Cancel anytime. Both plans include the same features. ${APP_ONLY_PURCHASE_NOTE}`}
          </p>
          <p className="mx-auto mt-3 max-w-xl text-base text-muted-foreground">{FREE_START}</p>
        </div>
      </section>

      <section className="px-5 pb-20 lg:px-10">
        <div className="mx-auto grid w-full max-w-4xl gap-5 lg:grid-cols-2">
          {tiers.map((t) => (
            <div
              key={t.name}
              className={`relative flex flex-col overflow-hidden rounded-3xl border p-8 ${
                t.featured
                  ? "border-primary/50 bg-card shadow-[var(--shadow-glow)]"
                  : "border-border/60 bg-card/50"
              }`}
            >
              {t.featured && (
                <span className="absolute right-6 top-6 rounded-full border border-primary/40 bg-primary/20 px-2.5 py-0.5 text-[10px] font-semibold uppercase tracking-widest text-indigo-glow">
                  Best value
                </span>
              )}
              <p className="text-sm font-semibold text-muted-foreground">{t.name}</p>
              <p className="mt-3 flex items-baseline gap-1">
                <span className="text-5xl" style={{ fontFamily: "var(--font-display)" }}>
                  {t.price}
                </span>
                <span className="text-sm text-muted-foreground">{t.cadence}</span>
              </p>
              <p className="mt-1 text-xs text-indigo-glow">{t.note}</p>
              <ul className="mt-6 flex-1 space-y-2.5">
                {t.perks.map((p) => (
                  <li key={p} className="flex items-start gap-2 text-sm">
                    <Check className="mt-0.5 h-4 w-4 shrink-0 text-indigo-glow" />
                    <span>{p}</span>
                  </li>
                ))}
              </ul>
              {checkoutOn ? (
                <Link
                  to="/paywall"
                  className={`mt-8 flex h-12 items-center justify-center rounded-full text-sm font-semibold transition ${
                    t.featured
                      ? "bg-foreground text-background hover:opacity-90"
                      : "border border-border bg-secondary/60 text-foreground hover:bg-secondary"
                  }`}
                >
                  Choose {t.name}
                </Link>
              ) : (
                <p
                  data-testid="web-checkout-off"
                  className="mt-8 flex min-h-12 items-center justify-center rounded-full border border-border/60 px-4 text-center text-xs font-medium text-muted-foreground"
                >
                  Subscribe in the RestPilot iPhone app
                </p>
              )}
            </div>
          ))}
        </div>
      </section>

      <section className="px-5 pb-24 lg:px-10 lg:pb-32">
        <div className="mx-auto w-full max-w-5xl overflow-hidden rounded-3xl border border-border/60 bg-card/40">
          <div className="grid grid-cols-[1.6fr_1fr_1fr_1fr] gap-2 border-b border-border/60 px-4 py-4 text-[10px] sm:px-6 sm:text-xs font-semibold uppercase tracking-widest text-muted-foreground">
            <span>Feature</span>
            <span className="text-center">Free</span>
            <span className="text-center">First 24 hours</span>
            <span className="text-center">Premium</span>
          </div>
          {PLAN_TABLE.map((row) => (
            <div
              key={row.label}
              className="grid grid-cols-[1.6fr_1fr_1fr_1fr] gap-2 items-center border-b border-border/40 px-4 py-4 text-sm sm:px-6 last:border-b-0"
            >
              <span className="text-foreground/90">{row.label}</span>
              {[row.free, row.day, row.premium].map((v, i) => (
                <span key={i} className="flex justify-center">
                  {v === true ? (
                    <Check className="h-4 w-4 text-indigo-glow" />
                  ) : v === false ? (
                    <span className="text-muted-foreground/50">—</span>
                  ) : (
                    <span className="text-center text-xs text-muted-foreground">{v}</span>
                  )}
                </span>
              ))}
            </div>
          ))}
        </div>
      </section>
    </div>
  );
}
