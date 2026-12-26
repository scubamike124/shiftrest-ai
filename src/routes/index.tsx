import { createFileRoute, Link } from "@tanstack/react-router";
import { useEffect, useState } from "react";
import {
  Moon,
  Sun,
  Coffee,
  Calendar,
  Watch,
  Shield,
  ArrowRight,
  Check,
  Car,
  Heart,
  Send,
  Sparkles,
  Mic,
  Waves,
  BellRing,
  MessageCircle,
  Repeat,
  Lock,
} from "lucide-react";
import { OrbBadge } from "@/components/PilotOrb";
import { WebOnly } from "@/components/native/WebOnly";
import { APP_ONLY_PURCHASE_NOTE, webCheckoutEnabled } from "@/lib/billing-flags";
import instrumentSerif400 from "@fontsource/instrument-serif/files/instrument-serif-latin-400-normal.woff2?url";

export const Route = createFileRoute("/")({
  head: () => ({
    meta: [
      { title: "RestPilot AI — Meet the AI companion that helps you sleep better" },
      {
        name: "description",
        content:
          "Meet Aura — the AI sleep companion you can see, tap, and talk to. Calming sounds, wind-down guidance, and a personal assistant built for shift life.",
      },
      {
        property: "og:title",
        content: "Meet the AI companion that helps you unwind, sleep & wake up better",
      },
      {
        property: "og:description",
        content:
          "Tap your companion after work. Ask for calming sounds or start a wind-down routine.",
      },
      { property: "og:url", content: "https://restpilotai.com/" },
      {
        property: "og:image",
        content:
          "https://restpilotai.com/__l5e/assets-v1/e4b561a7-322c-41a7-8444-f7749d8ba82f/og-cover.jpg",
      },
      {
        name: "twitter:image",
        content:
          "https://restpilotai.com/__l5e/assets-v1/e4b561a7-322c-41a7-8444-f7749d8ba82f/og-cover.jpg",
      },
    ],
    links: [
      { rel: "canonical", href: "https://restpilotai.com/" },
      // Preload the display font used by the hero H1 (LCP candidate).
      {
        rel: "preload",
        as: "font",
        type: "font/woff2",
        href: instrumentSerif400,
        crossOrigin: "anonymous",
      },
    ],
  }),
  component: Landing,
});

function Landing() {
  const [signedIn, setSignedIn] = useState<boolean | null>(null);
  const [showBelowFold, setShowBelowFold] = useState(false);
  useEffect(() => {
    // Defer the supabase-js import so the whole SDK doesn't ship in the
    // marketing `/` chunk — we only need it to upgrade the CTA target for
    // already-signed-in visitors.
    let cancelled = false;
    import("@/integrations/supabase/client").then(({ supabase }) => {
      if (cancelled) return;
      supabase.auth.getSession().then(({ data }) => {
        if (!cancelled) setSignedIn(!!data.session);
      });
    });
    // Defer below-fold work until the browser is idle so hero LCP stays fast.
    const w = window as Window & { requestIdleCallback?: (cb: () => void) => number };
    const schedule = w.requestIdleCallback ?? ((cb: () => void) => window.setTimeout(cb, 200));
    schedule(() => setShowBelowFold(true));
    return () => {
      cancelled = true;
    };
  }, []);
  const ctaHref = signedIn ? "/dashboard" : "/auth";

  return (
    <div
      className="overflow-hidden"
      style={{ paddingBottom: "calc(env(safe-area-inset-bottom, 0px) + 4.5rem)" }}
    >
      <Hero ctaHref={ctaHref} />
      <LogoTicker />
      {showBelowFold && (
        <>
          <CompanionShowcaseSection ctaHref={ctaHref} />
          <DayInLifeSection />
          <DashboardSection />
          {/* Prices and trial calls to action are website-only (not in the iPhone app). */}
          <WebOnly>
            <PricingPreview ctaHref={ctaHref} />
            <CtaBand ctaHref={ctaHref} />
          </WebOnly>
        </>
      )}
    </div>
  );
}

/* ============================================================ HERO */

// Signed-out visitors tapping a "start" CTA are new customers: open the create-account form,
// not "Welcome back".
const ctaSearch = (href: string) => (href === "/auth" ? { mode: "signup" } : undefined);

function Hero({ ctaHref }: { ctaHref: string }) {
  return (
    <section className="relative isolate min-h-[70vh]">
      <div
        className="pointer-events-none absolute inset-0 -z-10 contain-strict"
        style={{ background: "var(--gradient-hero)" }}
        aria-hidden
      />
      {/* Fixed-size aurora layers reduce CLS while the blur paints (Lighthouse). */}
      <div
        className="pointer-events-none absolute -top-32 left-1/2 -z-10 h-[600px] w-[900px] max-w-[100vw] -translate-x-1/2 rounded-full bg-indigo/30 blur-[160px] contain-paint"
        style={{ minHeight: 600 }}
        aria-hidden
      />
      <div
        className="pointer-events-none absolute right-0 top-40 -z-10 h-[400px] w-[400px] rounded-full bg-indigo-glow/20 blur-[120px] contain-paint"
        style={{ minHeight: 400 }}
        aria-hidden
      />

      <div className="mx-auto w-full max-w-7xl px-5 pt-20 pb-20 lg:px-10 lg:pt-28 lg:pb-24">
        <div className="grid items-center gap-12 lg:grid-cols-[1.05fr_1fr] lg:gap-16">
          <div>
            <span className="inline-flex items-center gap-2 rounded-full border border-primary/30 bg-secondary/40 px-3 py-1 text-xs font-medium text-indigo-glow backdrop-blur-sm">
              <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-indigo-glow" />
              Aura · the AI companion you can see, tap & talk to
            </span>
            <h1
              className="mt-6 text-4xl leading-[1.05] tracking-tight sm:text-6xl lg:text-7xl"
              style={{ fontFamily: "var(--font-display)" }}
            >
              {/* Mobile: short, punchy */}
              <span className="sm:hidden">
                Meet the AI <span className="italic text-indigo-glow">companion</span> that helps
                you sleep better.
              </span>
              {/* Tablet + desktop: full editorial line */}
              <span className="hidden sm:inline">
                Meet the AI <span className="italic text-indigo-glow">companion</span> that helps
                you unwind, sleep, and wake up better.
              </span>
            </h1>
            <p className="mt-5 max-w-xl text-base leading-relaxed text-muted-foreground sm:mt-6 sm:text-lg">
              <span className="sm:hidden">
                Tap to talk. Sleep sounds and wind-down guidance — one calm assistant for the hours
                that wreck everyone else.
              </span>
              <span className="hidden sm:inline">
                Tap your companion after work, ask for calming sounds, or start a wind-down routine
                — a personal assistant built for shift life.
              </span>
            </p>

            <div className="mt-8 flex flex-wrap items-center gap-3">
              <WebOnly>
                <Link
                  to={ctaHref}
                  search={ctaSearch(ctaHref) as never}
                  className="group inline-flex items-center gap-2 rounded-full bg-foreground px-6 py-3.5 text-sm font-semibold text-background transition hover:opacity-90"
                >
                  {webCheckoutEnabled() ? "Start free — 14 days" : "Get started free"}
                  <ArrowRight className="h-4 w-4 transition-transform group-hover:translate-x-0.5" />
                </Link>
              </WebOnly>
              <Link
                to="/companion"
                search={{ intro: 1, greet: 1 }}
                className="inline-flex items-center gap-2 rounded-full border border-border bg-card/60 px-6 py-3.5 text-sm font-semibold text-foreground backdrop-blur-sm transition hover:bg-card"
              >
                <Mic className="h-4 w-4 text-indigo-glow" />
                Meet your Companion
              </Link>
            </div>

            {/* Capability chips — what Aura actually does */}
            <div className="mt-7 flex flex-wrap gap-2">
              <CapChip icon={Mic} label="Tap to talk" />
              <CapChip icon={Waves} label="Sleep sounds" />
              <CapChip icon={Moon} label="Wind-down guidance" />
            </div>

            <p className="mt-5 text-xs text-muted-foreground">
              <Shield className="mr-1.5 inline h-3.5 w-3.5 text-indigo-glow" />
              Private by default · Personalized memory
            </p>
            <p className="mt-2 text-xs text-muted-foreground">
              <Link to="/science" className="text-indigo-glow underline-offset-2 hover:underline">
                Grounded in circadian & shift-work research →
              </Link>
            </p>
          </div>

          <div className="relative mx-auto w-full max-w-lg">
            <HeroStack ctaHref={ctaHref} />
          </div>
        </div>
      </div>
    </section>
  );
}

function CapChip({ icon: Icon, label }: { icon: typeof Shield; label: string }) {
  return (
    <span className="inline-flex items-center gap-1.5 rounded-full border border-border/60 bg-card/50 px-3 py-1.5 text-xs font-medium text-foreground backdrop-blur-sm">
      <Icon className="h-3.5 w-3.5 text-indigo-glow" />
      {label}
    </span>
  );
}

function HeroStack({ ctaHref }: { ctaHref: string }) {
  // Avatar always opens the live Companion experience. If the user isn't
  // signed in yet, the /auth route will round-trip them back to /companion
  // via ?return= so the tap never lands on a dead end.
  const avatarTarget = ctaHref === "/dashboard" ? "/companion" : "/auth";
  const avatarSearch = ctaHref === "/dashboard" ? { greet: 1 } : { return: "/companion?greet=1" };
  return (
    <div className="relative w-full lg:aspect-[5/6]">
      {/* Primary: Companion glass card */}
      <Link
        to={avatarTarget}
        search={avatarSearch as never}
        aria-label="Open your AI Companion"
        className="group relative flex aspect-[5/6] w-full flex-col items-center justify-between rounded-[36px] border border-white/10 bg-card/60 p-6 text-center shadow-[var(--shadow-card)] backdrop-blur-xl transition hover:border-primary/40 sm:p-8 lg:absolute lg:inset-0 lg:aspect-auto"
        style={{
          background:
            "radial-gradient(120% 80% at 50% 0%, oklch(0.32 0.14 280 / 0.55), transparent 60%), linear-gradient(180deg, oklch(0.16 0.04 270 / 0.85), oklch(0.10 0.03 270 / 0.85))",
        }}
      >
        {/* glow ring behind avatar */}
        <div className="pointer-events-none absolute left-1/2 top-[18%] -z-10 h-72 w-72 -translate-x-1/2 rounded-full bg-indigo/40 blur-3xl" />

        <div className="flex flex-col items-center pt-2">
          <p className="text-[10px] font-semibold uppercase tracking-[0.3em] text-indigo-glow">
            Live · Tap to talk to Aura
          </p>
          <p className="mt-2 text-3xl sm:text-4xl" style={{ fontFamily: "var(--font-display)" }}>
            Meet Aura.
          </p>
          <p className="mt-1.5 max-w-[18rem] text-xs italic text-muted-foreground">
            "Hey — rough shift? Let's wind down."
          </p>
        </div>

        <div className="relative">
          <OrbBadge state="idle" size="lg" />
        </div>

        <div className="flex w-full flex-col items-center gap-3">
          <span className="inline-flex items-center gap-2 rounded-full border border-primary/40 bg-background/60 px-5 py-2.5 text-sm font-semibold text-foreground backdrop-blur-md transition group-hover:scale-[1.02]">
            <Mic className="h-4 w-4 text-indigo-glow" />
            Tap to talk
            <span className="pulse-dot ml-1 h-1.5 w-1.5 rounded-full bg-indigo-glow" />
          </span>
          <div className="flex flex-wrap items-center justify-center gap-1.5 text-[10px] font-medium uppercase tracking-widest text-muted-foreground">
            <span className="rounded-full border border-border/60 bg-card/50 px-2.5 py-1">
              Sleep sounds
            </span>
            <span className="rounded-full border border-border/60 bg-card/50 px-2.5 py-1">
              Coach chat
            </span>
            <span className="rounded-full border border-border/60 bg-card/50 px-2.5 py-1">
              Wind-down
            </span>
          </div>
        </div>
      </Link>

      {/* Tonight tile — stacked under hero on mobile, floats at lg+ (top-right, clear of mic CTA) */}
      <div className="mt-4 w-full rounded-2xl border border-primary/30 bg-background/90 p-3.5 shadow-[var(--shadow-glow)] backdrop-blur-xl float-y lg:absolute lg:-right-6 lg:-top-6 lg:mt-0 lg:w-[44%] lg:max-w-[220px]">
        <div className="flex items-center justify-between">
          <p className="text-[9px] font-semibold uppercase tracking-[0.25em] text-indigo-glow">
            Example · Tue
          </p>
          <span className="flex h-6 w-6 items-center justify-center rounded-full border border-primary/30 bg-secondary">
            <Moon className="h-3 w-3 text-indigo-glow" />
          </span>
        </div>
        <p className="mt-1 text-base leading-tight" style={{ fontFamily: "var(--font-display)" }}>
          Sleep window 8:40 AM
        </p>
        <div className="relative mx-auto mt-1 aspect-square w-full max-w-[140px]">
          <CircadianDial />
        </div>
      </div>
    </div>
  );
}

function CircadianDial() {
  const R = 110;
  const C = 2 * Math.PI * R;
  return (
    <>
      <svg viewBox="0 0 280 280" className="h-full w-full -rotate-90">
        <circle cx="140" cy="140" r={R} fill="none" stroke="var(--secondary)" strokeWidth="14" />
        <circle
          cx="140"
          cy="140"
          r={R}
          fill="none"
          stroke="var(--indigo)"
          strokeWidth="14"
          strokeLinecap="round"
          strokeDasharray={`${C * 0.42} ${C}`}
          strokeDashoffset={-C * 0.05}
        />
        <circle
          cx="140"
          cy="140"
          r={R}
          fill="none"
          stroke="var(--amber)"
          strokeWidth="10"
          strokeLinecap="round"
          opacity="0.85"
          strokeDasharray={`${C * 0.04} ${C}`}
          strokeDashoffset={-C * 0.47}
        />
        <circle
          cx="140"
          cy="140"
          r={R}
          fill="none"
          stroke="var(--indigo-glow)"
          strokeWidth="8"
          strokeLinecap="round"
          opacity="0.8"
          strokeDasharray={`${C * 0.32} ${C}`}
          strokeDashoffset={-C * 0.51}
        />
      </svg>
      <div className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center">
        <p className="text-4xl" style={{ fontFamily: "var(--font-display)" }}>
          22
        </p>
        <p className="text-[10px] font-semibold uppercase tracking-widest text-muted-foreground">
          Debt · low
        </p>
      </div>
    </>
  );
}

/* ============================================================ LOGO TICKER */

function LogoTicker() {
  const roles = [
    "ICU Nurses",
    "Airline Pilots",
    "Firefighters",
    "ER Physicians",
    "Long-haul Drivers",
    "Police Officers",
    "Air Traffic Control",
    "Offshore Crews",
    "Paramedics",
    "NICU RNs",
  ];
  const items = [...roles, ...roles];
  return (
    <section className="relative isolate z-0 mt-6 border-y border-border/60 bg-background/40 py-8">
      <p className="text-center text-[10px] font-semibold uppercase tracking-[0.3em] text-muted-foreground">
        Built for people who work when others sleep
      </p>
      {/* contain: paint clips the 3,000 px marquee to this box in every engine,
          so it can never widen the page (iOS Safari would zoom the page out). */}
      <div className="mt-5 w-full max-w-full overflow-hidden [contain:paint]">
        <div className="ticker-track flex w-max gap-12 whitespace-nowrap text-sm text-muted-foreground/70">
          {items.map((r, i) => (
            <span key={i} className="inline-flex items-center gap-3">
              <span className="h-1 w-1 rounded-full bg-indigo-glow/60" />
              {r}
            </span>
          ))}
        </div>
      </div>
    </section>
  );
}

/* Dead marketing sections (LiveCoachSection, CoachMock, LongClockSection,
   TimelineMock, Legend) removed — not rendered on the landing page. */

function ChipBtn({ children }: { children: React.ReactNode }) {
  return (
    <span className="rounded-full border border-primary/30 bg-secondary/60 px-3 py-1 text-indigo-glow">
      {children}
    </span>
  );
}

function Stat({ label, value, tone }: { label: string; value: string; tone?: "good" }) {
  return (
    <div className="rounded-xl border border-border/60 bg-background/40 px-4 py-3">
      <p className="text-[10px] font-semibold uppercase tracking-widest text-muted-foreground">
        {label}
      </p>
      <p className={`mt-1 text-xl font-semibold ${tone === "good" ? "text-indigo-glow" : ""}`}>
        {value}
      </p>
    </div>
  );
}

/* ============================================================ DASHBOARD + RECOMMENDATIONS */

function DashboardSection() {
  return (
    <section className="border-y border-border/60 bg-background/40 py-24 lg:py-32">
      <div className="mx-auto w-full max-w-7xl px-5 lg:px-10">
        <div className="text-center">
          <Eyebrow>Your dashboard · example</Eyebrow>
          <h2 className="mx-auto mt-3 max-w-2xl text-4xl leading-tight tracking-tight lg:text-5xl">
            Personalized recommendations, built from your shifts.
          </h2>
        </div>

        <div className="relative mt-14">
          <div className="pointer-events-none absolute -inset-x-10 -inset-y-6 rounded-[44px] bg-indigo/15 blur-3xl" />
          <div className="relative grid gap-4 rounded-[28px] border border-border bg-card/70 p-5 shadow-[var(--shadow-card)] backdrop-blur-xl lg:grid-cols-12 lg:p-7">
            {/* hero stat */}
            <div
              className="lg:col-span-4 rounded-2xl border border-primary/30 p-5"
              style={{ background: "var(--gradient-cta)" }}
            >
              <p className="text-[10px] font-semibold uppercase tracking-widest text-primary-foreground/80">
                Circadian debt
              </p>
              <p
                className="mt-1 text-6xl font-semibold text-primary-foreground"
                style={{ fontFamily: "var(--font-display)" }}
              >
                22
              </p>
              <p className="mt-1 text-xs text-primary-foreground/80">/100 · low</p>
              <div className="mt-5 h-1.5 rounded-full bg-background/30">
                <div className="h-full w-[22%] rounded-full bg-primary-foreground" />
              </div>
            </div>

            {/* next sleep */}
            <div className="lg:col-span-4 rounded-2xl border border-border bg-background/40 p-5">
              <p className="text-[10px] font-semibold uppercase tracking-widest text-indigo-glow">
                Next sleep
              </p>
              <p className="mt-1 text-3xl font-semibold">8:40 AM → 4:20 PM</p>
              <p className="text-xs text-muted-foreground">7h 40m · after a night shift</p>
              <div className="mt-4 flex gap-2 text-[11px]">
                <ChipBtn>Blackout 7:15 AM</ChipBtn>
                <ChipBtn>Wind-down 7:40 AM</ChipBtn>
              </div>
            </div>

            {/* last night */}
            <div className="lg:col-span-4 rounded-2xl border border-border bg-background/40 p-5">
              <p className="text-[10px] font-semibold uppercase tracking-widest text-indigo-glow">
                Last night
              </p>
              <p className="mt-1 text-3xl font-semibold">6h 04m</p>
              <p className="text-xs text-muted-foreground">1h 36m under your target</p>
              <div className="mt-4 flex h-2 gap-0.5">
                <div className="h-full w-[20%] rounded-l-sm bg-indigo" />
                <div className="h-full w-[35%] bg-indigo-glow" />
                <div className="h-full w-[25%] bg-amber/70" />
                <div className="h-full w-[20%] rounded-r-sm bg-secondary" />
              </div>
            </div>

            {/* recommendations list */}
            <div className="lg:col-span-7 rounded-2xl border border-border bg-background/40 p-5">
              <div className="flex items-center justify-between">
                <p className="text-[10px] font-semibold uppercase tracking-widest text-indigo-glow">
                  Today's recommendations
                </p>
                <span className="text-[10px] text-muted-foreground">Example</span>
              </div>
              <ul className="mt-3 divide-y divide-border/60">
                {[
                  { i: Sun, t: "Bright light 7:00–9:00 PM", s: "Anchors tonight's shift start." },
                  {
                    i: Coffee,
                    t: "Last caffeine 1:00 AM",
                    s: "Well before your 8:40 AM sleep.",
                  },
                  {
                    i: Moon,
                    t: "Blackout window 7:15 AM",
                    s: "For the way home and until you sleep.",
                  },
                  { i: Heart, t: "4-7-8 breathing", s: "To unwind before you go to bed." },
                ].map((r, i) => (
                  <li key={i} className="flex items-start gap-3 py-3">
                    <span className="mt-0.5 flex h-7 w-7 items-center justify-center rounded-lg border border-primary/30 bg-secondary/60">
                      <r.i className="h-3.5 w-3.5 text-indigo-glow" />
                    </span>
                    <div>
                      <p className="text-sm font-medium">{r.t}</p>
                      <p className="text-xs text-muted-foreground">{r.s}</p>
                    </div>
                    <Check className="ml-auto mt-1 h-4 w-4 text-indigo-glow/60" />
                  </li>
                ))}
              </ul>
            </div>

            {/* week strip */}
            <div className="lg:col-span-5 rounded-2xl border border-border bg-background/40 p-5">
              <p className="text-[10px] font-semibold uppercase tracking-widest text-indigo-glow">
                This week
              </p>
              <div className="mt-3 grid grid-cols-7 gap-1.5">
                {["M", "T", "W", "T", "F", "S", "S"].map((d, i) => {
                  const heights = [40, 70, 55, 80, 60, 25, 30];
                  const active = i === 1;
                  return (
                    <div key={i} className="flex flex-col items-center gap-1.5">
                      <div className="flex h-20 w-full items-end overflow-hidden rounded-md bg-secondary/40">
                        <div
                          className="w-full"
                          style={{
                            height: `${heights[i]}%`,
                            background: active
                              ? "linear-gradient(180deg, var(--indigo-glow), var(--indigo))"
                              : "linear-gradient(180deg, var(--indigo)/.6, var(--secondary))",
                          }}
                        />
                      </div>
                      <span
                        className={`text-[10px] ${active ? "text-indigo-glow font-semibold" : "text-muted-foreground"}`}
                      >
                        {d}
                      </span>
                    </div>
                  );
                })}
              </div>
              <p className="mt-3 text-xs text-muted-foreground">
                Planned sleep hours · example week
              </p>
            </div>
          </div>
        </div>
      </div>
    </section>
  );
}

/* ============================================================ PRICING */

function PricingPreview({ ctaHref }: { ctaHref: string }) {
  const tiers = [
    {
      name: "Monthly",
      price: "$7.99",
      cadence: "/ month",
      perks: ["14-day free trial", "All AI features"],
      featured: false,
    },
    {
      name: "Annual",
      price: "$49.99",
      cadence: "/ year",
      perks: ["Save 48% vs monthly", "Priority AI capacity", "Everything in Monthly"],
      featured: true,
    },
  ];
  return (
    <section className="py-24 lg:py-32" id="pricing">
      <div className="mx-auto w-full max-w-7xl px-5 lg:px-10">
        <div className="text-center">
          <Eyebrow>Pricing</Eyebrow>
          <h2 className="mx-auto mt-3 max-w-2xl text-4xl leading-tight tracking-tight lg:text-5xl">
            Simple plans. No clinical pricing games.
          </h2>
        </div>
        <div className="mx-auto mt-14 grid max-w-4xl gap-5 lg:grid-cols-2">
          {tiers.map((t) => (
            <div
              key={t.name}
              className={`relative overflow-hidden rounded-3xl border p-8 transition ${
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
              <ul className="mt-6 space-y-2.5">
                {t.perks.map((p) => (
                  <li key={p} className="flex items-start gap-2 text-sm">
                    <Check className="mt-0.5 h-4 w-4 shrink-0 text-indigo-glow" />
                    <span>{p}</span>
                  </li>
                ))}
              </ul>
              <Link
                to={ctaHref}
                search={ctaSearch(ctaHref) as never}
                className={`mt-8 flex h-12 items-center justify-center rounded-full text-sm font-semibold transition ${
                  t.featured
                    ? "bg-foreground text-background hover:opacity-90"
                    : "border border-border bg-secondary/60 text-foreground hover:bg-secondary"
                }`}
              >
                {webCheckoutEnabled() ? "Get started" : "Create a free account"}
              </Link>
            </div>
          ))}
        </div>
        <p className="mt-8 text-center text-xs text-muted-foreground">
          {webCheckoutEnabled()
            ? "Cancel anytime. Billed through Stripe."
            : `Cancel anytime. ${APP_ONLY_PURCHASE_NOTE}`}{" "}
          <Link to="/pricing" className="text-indigo-glow underline-offset-2 hover:underline">
            See full comparison
          </Link>
        </p>
      </div>
    </section>
  );
}

/* ============================================================ CTA */

function CtaBand({ ctaHref }: { ctaHref: string }) {
  return (
    <section className="px-5 pb-24 lg:px-10 lg:pb-32">
      <div
        className="relative mx-auto w-full max-w-7xl overflow-hidden rounded-[40px] border border-primary/30 p-12 lg:p-20"
        style={{ background: "var(--gradient-hero)" }}
      >
        <div className="pointer-events-none absolute -right-20 -top-20 h-72 w-72 rounded-full bg-indigo/40 blur-3xl breathe" />
        <div className="pointer-events-none absolute -left-32 bottom-0 h-72 w-72 rounded-full bg-indigo-glow/30 blur-3xl" />
        <div className="relative max-w-2xl">
          <h2
            className="text-4xl leading-tight tracking-tight lg:text-6xl"
            style={{ fontFamily: "var(--font-display)" }}
          >
            Your next great week of sleep starts tonight.
          </h2>
          <p className="mt-5 text-lg text-muted-foreground">
            {webCheckoutEnabled()
              ? "Free for 14 days. No card games. Cancel from your account anytime."
              : "Start with a free account. Premium plans include a 14-day free trial."}
          </p>
          <Link
            to={ctaHref}
            search={ctaSearch(ctaHref) as never}
            className="group mt-8 inline-flex items-center gap-2 rounded-full bg-foreground px-7 py-4 text-sm font-semibold text-background transition hover:opacity-90"
          >
            {webCheckoutEnabled() ? "Start free trial" : "Create a free account"}
            <ArrowRight className="h-4 w-4 transition-transform group-hover:translate-x-0.5" />
          </Link>
        </div>
      </div>
    </section>
  );
}

/* ============================================================ DAY IN THE LIFE */

const dayMoments = [
  {
    time: "8:15 AM",
    icon: Coffee,
    headline: "Hold caffeine 90 minutes",
    body: "Cortisol is still doing its job. RestPilot suggests water and 10 minutes of east-facing sunlight first — your real energy comes from light, not the cup.",
    tag: "Caffeine timing · personalized",
  },
  {
    time: "2:30 PM",
    icon: Sun,
    headline: "Today's light plan moves",
    body: "A night shift is coming up. The light plan moves bright light to 6–8 PM and blackout to 7 AM tomorrow.",
    tag: "Shift aware · light plan",
  },
  {
    time: "5:45 PM",
    icon: Car,
    headline: "Leave by 5:42",
    body: "Your event starts at 6:30. RestPilot takes off your usual travel time and a buffer, and can remind you when it is time to go.",
    tag: "Commute · leave-by reminder",
  },
  {
    time: "9:00 PM",
    icon: Moon,
    headline: "Wind-down moved up 30 min",
    body: "Tomorrow flips you onto a night rotation. The plan starts wind-down at 9:00 PM and suggests a short anchor sleep before the shift.",
    tag: "Rotation-aware coach",
  },
  {
    time: "Next morning",
    icon: Heart,
    headline: "A look at the week ahead",
    body: "Long Clock lays out the next 7 days from your shifts: when to sleep, when to get light, and where recovery gets tight.",
    tag: "Long Clock · 7 days",
    final: true,
  },
];

function DayInLifeSection() {
  return (
    <section className="relative py-24 lg:py-32">
      <div
        className="pointer-events-none absolute inset-0 -z-10 opacity-70"
        style={{ background: "var(--gradient-hero)" }}
      />
      <div className="mx-auto w-full max-w-7xl px-5 lg:px-10">
        <div className="text-center">
          <Eyebrow>A day with RestPilot</Eyebrow>
          <h2 className="mx-auto mt-3 max-w-3xl text-4xl leading-tight tracking-tight lg:text-5xl">
            Small decisions. One better day.
          </h2>
          <p className="mx-auto mt-4 max-w-xl text-base leading-relaxed text-muted-foreground">
            An example: Tuesday for an ICU nurse on a 2/2/3 rotation, with the kind of advice
            RestPilot gives. The decisions stay with the nurse.
          </p>
        </div>

        <div className="relative mx-auto mt-14 max-w-3xl">
          {/* vertical spine */}
          <div className="pointer-events-none absolute left-[22px] top-2 bottom-2 w-px bg-gradient-to-b from-transparent via-primary/40 to-transparent lg:left-1/2 lg:-translate-x-px" />

          <ol className="space-y-5">
            {dayMoments.map((m, i) => {
              const Icon = m.icon;
              const right = i % 2 === 1;
              return (
                <li key={i} className="relative lg:grid lg:grid-cols-2 lg:gap-10">
                  {/* node */}
                  <span className="absolute left-[14px] top-5 z-10 flex h-5 w-5 items-center justify-center rounded-full border border-primary/50 bg-background lg:left-1/2 lg:-translate-x-1/2">
                    <span className="pulse-dot h-2 w-2 rounded-full bg-indigo-glow" />
                  </span>

                  <div
                    className={`pl-12 lg:pl-0 ${right ? "lg:col-start-2 lg:pl-10" : "lg:pr-10 lg:text-right"}`}
                  >
                    <div
                      className={`relative overflow-hidden rounded-2xl border p-5 backdrop-blur-xl ${
                        m.final
                          ? "border-primary/50 bg-card shadow-[var(--shadow-glow)]"
                          : "border-border/60 bg-card/70"
                      }`}
                    >
                      <div
                        className={`flex items-center gap-3 ${right ? "" : "lg:flex-row-reverse"}`}
                      >
                        <span className="flex h-9 w-9 items-center justify-center rounded-xl border border-primary/30 bg-secondary/60">
                          <Icon className="h-4 w-4 text-indigo-glow" />
                        </span>
                        <div className={right ? "" : "lg:text-right"}>
                          <p className="text-[10px] font-semibold uppercase tracking-[0.25em] text-indigo-glow">
                            {m.time}
                          </p>
                          <p className="text-lg font-semibold leading-tight text-foreground">
                            {m.headline}
                          </p>
                        </div>
                      </div>
                      <p className="mt-3 text-sm leading-relaxed text-foreground/85">{m.body}</p>
                      <span
                        className={`mt-3 inline-flex items-center gap-1.5 rounded-full border border-border bg-background/60 px-2.5 py-0.5 text-[10px] text-muted-foreground ${right ? "" : "lg:float-right"}`}
                      >
                        <Sparkles className="h-3 w-3 text-indigo-glow" />
                        {m.tag}
                      </span>
                    </div>
                  </div>
                </li>
              );
            })}
          </ol>
        </div>

        <div className="mx-auto mt-14 grid max-w-4xl gap-3 sm:grid-cols-3">
          <Stat label="Bright light" value="6–8 PM" tone="good" />
          <Stat label="Leave by" value="5:42 PM" tone="good" />
          <Stat label="Wind-down" value="9:00 PM" />
        </div>
      </div>
    </section>
  );
}

/* ============================================================ shared */

function Eyebrow({ children }: { children: React.ReactNode }) {
  return (
    <p className="text-[11px] font-semibold uppercase tracking-[0.25em] text-indigo-glow">
      {children}
    </p>
  );
}

/* ============================================================ MEET AURA */

function CompanionShowcaseSection({ ctaHref }: { ctaHref: string }) {
  const skills: { icon: typeof Moon; title: string; body: string }[] = [
    {
      icon: Heart,
      title: "Wind-down after shift",
      body: "Decompress with paced breathing and a calm voice that knows your night.",
    },
    {
      icon: Waves,
      title: "Sleep sounds & mixes",
      body: "Rain, ocean, fan — start by voice, save your perfect mix.",
    },
    {
      icon: MessageCircle,
      title: "Nightly guidance",
      body: "Ask before bed or when you wake. Answers that fit your shifts — never preachy.",
    },
    {
      icon: Repeat,
      title: "Routines & reminders",
      body: "‘Goodnight’ starts your wind-down sounds with a 45-minute timer. One word, one tap.",
    },
    {
      icon: Lock,
      title: "Private memory",
      body: "Yours alone. View it, export it, wipe it — anytime.",
    },
  ];
  return (
    <section id="meet-aura" className="relative py-24 lg:py-32">
      <div
        className="pointer-events-none absolute inset-0 -z-10 opacity-70"
        style={{ background: "var(--gradient-hero)" }}
      />
      <div className="pointer-events-none absolute left-1/2 top-1/3 -z-10 h-[500px] w-[700px] -translate-x-1/2 rounded-full bg-indigo/25 blur-[140px]" />

      <div className="mx-auto w-full max-w-7xl px-5 lg:px-10">
        <div className="mx-auto max-w-2xl text-center">
          <Eyebrow>The companion</Eyebrow>
          <h2 className="mt-3 text-4xl leading-tight tracking-tight lg:text-5xl">
            A real AI sleep assistant.{" "}
            <em className="not-italic text-indigo-glow">Always one tap away.</em>
          </h2>
          <p className="mt-5 text-base leading-relaxed text-muted-foreground">
            Open Aura from the menu on your phone or the corner of the screen on a computer. Ask by
            voice or text about sleep, sounds, reminders, and recovery around your real shifts.
          </p>
        </div>

        <div className="mt-14 grid items-stretch gap-5 lg:grid-cols-[1.05fr_1.4fr]">
          {/* Avatar showcase — desktop only to avoid duplicating the hero on mobile */}
          <div
            className="relative hidden flex-col items-center justify-center overflow-hidden rounded-[32px] border border-white/10 p-8 text-center shadow-[var(--shadow-card)] backdrop-blur-xl lg:flex lg:p-12"
            style={{
              background:
                "radial-gradient(120% 90% at 50% 10%, oklch(0.34 0.16 280 / 0.55), transparent 65%), linear-gradient(180deg, oklch(0.16 0.04 270 / 0.85), oklch(0.10 0.03 270 / 0.85))",
            }}
          >
            <div className="pointer-events-none absolute left-1/2 top-1/3 -z-10 h-72 w-72 -translate-x-1/2 rounded-full bg-indigo-glow/30 blur-3xl" />
            <p className="text-[10px] font-semibold uppercase tracking-[0.3em] text-indigo-glow">
              Tap the avatar to talk
            </p>
            <div className="my-8">
              <OrbBadge state="idle" size="lg" />
            </div>
            <p className="text-2xl leading-tight" style={{ fontFamily: "var(--font-display)" }}>
              "Goodnight. Want me to start your wind-down?"
            </p>
            <p className="mt-3 max-w-xs text-sm text-muted-foreground">
              Voice or text. Streaming, premium, and tuned to how you actually sleep.
            </p>
            <Link
              to="/companion"
              search={{ intro: 1, greet: 1 }}
              className="mt-6 inline-flex items-center gap-2 rounded-full border border-primary/40 bg-background/60 px-5 py-2.5 text-sm font-semibold text-foreground backdrop-blur-md transition hover:bg-background/80"
            >
              <Mic className="h-4 w-4 text-indigo-glow" />
              Meet your Companion
            </Link>
          </div>

          {/* Capability bento */}
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 sm:gap-4 lg:grid-cols-3">
            {skills.map((s) => (
              <div
                key={s.title}
                className="group relative overflow-hidden rounded-[22px] border border-white/10 bg-card/60 p-5 backdrop-blur-xl transition hover:border-primary/40"
              >
                <span className="pointer-events-none absolute -right-6 -top-6 h-24 w-24 rounded-full bg-indigo/15 blur-2xl transition group-hover:bg-indigo/25" />
                <span className="inline-flex h-9 w-9 items-center justify-center rounded-xl border border-primary/30 bg-secondary/60">
                  <s.icon className="h-4 w-4 text-indigo-glow" />
                </span>
                <p className="mt-3 text-sm font-semibold text-foreground">{s.title}</p>
                <p className="mt-1 text-sm leading-relaxed text-muted-foreground sm:text-xs">
                  {s.body}
                </p>
              </div>
            ))}
          </div>
        </div>
      </div>
    </section>
  );
}
