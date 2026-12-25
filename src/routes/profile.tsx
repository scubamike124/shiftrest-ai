import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import { requireSession } from "@/lib/require-session";
import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useServerFn } from "@tanstack/react-start";
import { deleteAccountFn, exportAccountFn, purgeAiMemoryFn } from "@/lib/account.functions";
import {
  Bell as _UnusedBell,
  Moon,
  Sun,
  ChevronRight,
  Sparkles,
  MapPin,
  Users,
  Heart,
  Shield,
  FileText,
  Trash2,
  LogIn,
  LogOut,
  Lock,
} from "lucide-react";
import { DISCLAIMER } from "@/lib/shifts";
import {
  fetchEmployers,
  addEmployer,
  updateEmployer,
  deleteEmployer,
  EMPLOYER_COLORS,
  type Employer,
} from "@/lib/employers";
import { Briefcase, Plus as PlusIcon, Star } from "lucide-react";
import { supabase } from "@/integrations/supabase/client";
import {
  DEFAULT_PREFS,
  clearPrefsMigrationFlag,
  fetchPrefs,
  savePrefs,
  AuthRequiredError,
  type Prefs,
} from "@/lib/prefs";
import { scheduleNextWindDown } from "@/lib/notify";
import { mondayIso } from "@/lib/schedule";
import { getSubscriptionState } from "@/lib/subscription";
import { createPortalSession } from "@/lib/billing.functions";
import { useIsNativeApp } from "@/lib/native-app";
import { PLAN_RETURN_KEY, planReturn } from "@/lib/entitlements/plan-navigation";
import { FreeAccessLine, MY_ACCESS } from "@/components/subscription/FreeAccess";
import { refreshAIAllowance } from "@/hooks/use-ai-allowance";
import { APPLE_SUBSCRIPTIONS_URL, iapAvailable, manageStoreSubscription } from "@/lib/entitlements/iap-bridge";
import { getStripeEnvironment, isPaymentsConfigured } from "@/lib/stripe";
import { toast } from "sonner";
import { geocodeWeatherQuery } from "@/lib/weather/weather.functions";
import { WearableCard } from "@/components/WearableCard";
import { AppleHealthCard } from "@/components/native/AppleHealthCard";
import { NotificationsSection } from "@/components/NotificationsSection";
import { AssistantSettings } from "@/components/AssistantSettings";
import { VoiceSettings } from "@/components/voice/VoiceSettings";

export const Route = createFileRoute("/profile")({
  ssr: false,
  beforeLoad: requireSession,
  head: () => ({
    meta: [
      { title: "Profile & Preferences — RestPilot AI" },
      {
        name: "description",
        content: "Manage your sleep preferences, location, partner share, and wearable sync.",
      },
    ],
  }),
  component: Profile,
});

function Profile() {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const deleteAccount = useServerFn(deleteAccountFn);
  const exportAccount = useServerFn(exportAccountFn);
  const purgeAiMemory = useServerFn(purgeAiMemoryFn);
  const geocodeQuery = useServerFn(geocodeWeatherQuery);
  const [deleting, setDeleting] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [purging, setPurging] = useState(false);
  const { data: prefs = DEFAULT_PREFS } = useQuery({
    queryKey: ["prefs"],
    queryFn: fetchPrefs,
    initialData: DEFAULT_PREFS,
  });
  // perm state removed — NotificationsSection owns its own permission UI now.
  const [userEmail, setUserEmail] = useState<string | null>(null);
  // Local draft for the partner-name text input so we don't write on every keystroke.
  const [partnerDraft, setPartnerDraft] = useState(prefs.partnerName);
  useEffect(() => setPartnerDraft(prefs.partnerName), [prefs.partnerName]);
  // Preferred name — what the AI calls you across briefings, voice, notifications.
  const [preferredDraft, setPreferredDraft] = useState(prefs.preferredName);
  useEffect(() => setPreferredDraft(prefs.preferredName), [prefs.preferredName]);
  const [cityDraft, setCityDraft] = useState("");
  const [geocoding, setGeocoding] = useState(false);

  const mutation = useMutation({
    mutationFn: (partial: Partial<Prefs>) => savePrefs(partial),
    onMutate: async (partial) => {
      await queryClient.cancelQueries({ queryKey: ["prefs"] });
      const prev = queryClient.getQueryData<Prefs>(["prefs"]);
      queryClient.setQueryData<Prefs>(["prefs"], { ...(prev ?? DEFAULT_PREFS), ...partial });
      return { prev };
    },
    onError: (err, _vars, ctx) => {
      if (ctx?.prev) queryClient.setQueryData(["prefs"], ctx.prev);
      if (err instanceof AuthRequiredError) {
        toast.error("Sign in to save your location", {
          action: {
            label: "Sign in",
            onClick: () => navigate({ to: "/auth", search: { return: "/profile" } as never }),
          },
        });
      } else {
        toast.error("Couldn't save — please try again.");
      }
    },
    onSettled: async () => {
      await queryClient.invalidateQueries({ queryKey: ["prefs"] });
    },
  });

  const { data: subState, refetch: refetchSub } = useQuery({
    queryKey: ["subscription-state"],
    queryFn: getSubscriptionState,
  });
  const [portalLoading, setPortalLoading] = useState(false);
  // Inside the iPhone app: no upgrade card and no Stripe portal (Guideline 3.1.1).
  const inNativeApp = useIsNativeApp();
  // The iPhone app without App Store purchases is a free app: no plan, price,
  // billing or upgrade wording at all (Guideline 3.1.1).
  const freeApp = inNativeApp && !iapAvailable();

  useEffect(() => {
    supabase.auth.getSession().then(({ data }) => {
      setUserEmail(data.session?.user.email ?? null);
    });
    const { data: sub } = supabase.auth.onAuthStateChange((_e, session) => {
      setUserEmail(session?.user.email ?? null);
    });
    // Handle return from Stripe Checkout: poll for the webhook-written row so
    // Premium unlocks as soon as it lands (typically <5s, occasionally longer).
    if (typeof window !== "undefined") {
      const params = new URLSearchParams(window.location.search);
      if (params.get("checkout") === "success") {
        toast.success("Payment received — syncing your Premium access…");
        window.history.replaceState({}, "", window.location.pathname);
        let attempts = 0;
        const maxAttempts = 15; // ~30s
        const tick = async () => {
          attempts += 1;
          const { data: s } = await refetchSub();
          if (s?.isPremium) {
            toast.success("Premium unlocked.");
            void queryClient.invalidateQueries({ queryKey: MY_ACCESS });
            void refreshAIAllowance();
            const back = planReturn(sessionStorage.getItem(PLAN_RETURN_KEY));
            sessionStorage.removeItem(PLAN_RETURN_KEY);
            if (back) void navigate({ to: back as never, replace: true });
            return;
          }
          if (attempts < maxAttempts) setTimeout(tick, 2000);
          else
            toast.error(
              "We received your payment but couldn't confirm Premium yet. Refresh in a moment.",
            );
        };
        setTimeout(tick, 1500);
      }
    }
    return () => sub.subscription.unsubscribe();
  }, [refetchSub, queryClient, navigate]);

  async function handleSignOut() {
    // Ordered teardown per project guidance:
    // cancelQueries → clear per-user cache → clear React Query → signOut →
    // navigate with REPLACE (Back must not restore protected screens).
    await queryClient.cancelQueries();
    const { data: sess } = await supabase.auth.getSession();
    const uid = sess.session?.user.id ?? null;
    const { clearAllForUser } = await import("@/lib/offline/cache");
    clearAllForUser(uid);
    clearAllForUser(null); // also clear any anon-namespaced rows
    queryClient.clear();
    await supabase.auth.signOut();
    toast.success("Signed out.");
    navigate({ to: "/auth", replace: true });
  }

  async function handleManageSubscription() {
    if (!isPaymentsConfigured()) {
      toast.error("Payments aren't configured for this build yet.");
      return;
    }
    setPortalLoading(true);
    try {
      const result = await createPortalSession({
        data: {
          environment: getStripeEnvironment(),
          returnUrl: `${window.location.origin}/profile`,
        },
      });
      if ("error" in result) throw new Error(result.error);
      // Use same-tab navigation: mobile browsers block window.open() called
      // after an await (no user-gesture context), causing the button to spin
      // and silently do nothing. The portal returns the user to /profile.
      window.location.href = result.url;
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Couldn't open the billing portal.");
    } finally {
      setPortalLoading(false);
    }
  }

  function update<K extends keyof Prefs>(k: K, v: Prefs[K]) {
    mutation.mutate({ [k]: v } as Partial<Prefs>);
    if (k === "notifications" || k === "windDownMin") {
      // Re-schedule after the mutation settles — fetchPrefs in the scheduler will see the new value.
      setTimeout(() => scheduleNextWindDown(), 300);
    }
  }

  // Notification permission, subscription, and test fire are owned by
  // NotificationsSection. Legacy enableNotifs/testNotif removed in Upgrade 3.

  async function reverseGeocode(lat: number, lon: number): Promise<string | null> {
    // BigDataCloud's free no-auth reverse geocoder. Returns city + region without an API key.
    try {
      const r = await fetch(
        `https://api.bigdatacloud.net/data/reverse-geocode-client?latitude=${lat}&longitude=${lon}&localityLanguage=en`,
      );
      if (!r.ok) return null;
      const j = await r.json();
      const city =
        j?.city ||
        j?.locality ||
        j?.localityInfo?.administrative?.find(
          (a: { adminLevel?: number; name?: string }) => a.adminLevel === 8,
        )?.name ||
        j?.principalSubdivision;
      const region = j?.principalSubdivision || j?.countryName;
      if (!city) return null;
      return region && region !== city ? `${city}, ${region}` : city;
    } catch {
      return null;
    }
  }

  // City lookup runs on the server (geocodeWeatherQuery). A direct browser
  // call to the geocoder is blocked by the site's Content-Security-Policy
  // (connect-src), which is why "Los Angeles" used to come back "not found".
  async function geocodeCity(
    name: string,
  ): Promise<
    { status: "ok"; lat: number; lon: number; label: string } | { status: "not_found" | "unavailable" }
  > {
    try {
      const r = await geocodeQuery({ data: { query: name } });
      if (r.ok) return { status: "ok", lat: r.lat, lon: r.lon, label: r.label };
      return { status: r.reason };
    } catch {
      return { status: "unavailable" };
    }
  }

  const signedIn = userEmail !== null;

  function promptSignIn() {
    toast.error("Sign in to save your location", {
      action: {
        label: "Sign in",
        onClick: () => navigate({ to: "/auth", search: { return: "/profile" } as never }),
      },
    });
  }

  function detectLocation() {
    if (!signedIn) {
      promptSignIn();
      return;
    }
    if (!("geolocation" in navigator)) {
      toast.error("Geolocation not supported — enter your city below.");
      return;
    }
    toast.info("Detecting location…");
    navigator.geolocation.getCurrentPosition(
      async (pos) => {
        const lat = pos.coords.latitude;
        const lon = pos.coords.longitude;
        const label = await reverseGeocode(lat, lon);
        if (!label) {
          // Save coordinates for sunrise/sunset calculations, but leave the
          // user-facing label empty so we never display raw lat/lon.
          mutation.mutate({ lat, lon, locationLabel: "" });
          toast.error("We found your position but couldn't name the city — please type it below.");
          return;
        }
        try {
          await mutation.mutateAsync({ lat, lon, locationLabel: label });
        } catch {
          return; // the mutation's onError already told the user and rolled back
        }
        toast.success(`Location set to ${label}`);
      },
      (err) =>
        toast.error(
          err.code === err.PERMISSION_DENIED
            ? "Location permission is off for this site. Allow it in your browser settings, or type your city below."
            : "Couldn't detect your location — type your city below.",
        ),
      { enableHighAccuracy: false, timeout: 10000, maximumAge: 5 * 60_000 },
    );
  }

  async function saveCity() {
    const q = cityDraft.trim();
    if (!q) return;
    if (!signedIn) {
      promptSignIn();
      return;
    }
    setGeocoding(true);
    try {
      if (q.length < 2) {
        toast.error("Enter at least 2 letters of your city.");
        return;
      }
      if (q.length > 80) {
        toast.error("That's too long for a city name — enter just the city, or a ZIP code.");
        return;
      }
      const hit = await geocodeCity(q);
      if (hit.status !== "ok") {
        toast.error(
          hit.status === "unavailable"
            ? "The city lookup isn't responding right now. Your city wasn't changed — please try again."
            : "City not found — check the spelling or try a nearby larger city.",
        );
        return;
      }
      // Wait for the save: only say "set" once the server has stored it.
      try {
        await mutation.mutateAsync({ lat: hit.lat, lon: hit.lon, locationLabel: hit.label });
      } catch {
        return; // the mutation's onError already told the user and rolled back
      }
      setCityDraft("");
      toast.success(`Location set to ${hit.label}`);
    } finally {
      setGeocoding(false);
    }
  }

  // One-shot upgrade: if the stored label is coord-shaped (legacy bug), try to
  // resolve it to a real city name and persist that.
  useEffect(() => {
    if (!signedIn) return;
    const label = prefs.locationLabel?.trim() ?? "";
    const isCoords = /^-?\d+(\.\d+)?\s*,\s*-?\d+(\.\d+)?$/.test(label);
    const hasCoords = Number.isFinite(prefs.lat) && Number.isFinite(prefs.lon);
    if (!(label === "" || isCoords) || !hasCoords) return;
    // Skip if at default NYC coords (no real location was ever set).
    if (prefs.lat === DEFAULT_PREFS.lat && prefs.lon === DEFAULT_PREFS.lon) return;
    let cancelled = false;
    (async () => {
      const resolved = await reverseGeocode(prefs.lat, prefs.lon);
      if (!cancelled && resolved) {
        mutation.mutate({ lat: prefs.lat, lon: prefs.lon, locationLabel: resolved });
      }
    })();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [signedIn, prefs.lat, prefs.lon, prefs.locationLabel]);

  return (
    <main className="flex flex-col gap-6 px-5 pt-12">
      <header>
        <p className="text-xs font-semibold uppercase tracking-[0.2em] text-primary">Profile</p>
        <h1 className="mt-2 text-3xl font-bold">Your preferences</h1>
        <p className="mt-1 text-sm text-muted-foreground">
          Fine-tune how RestPilot plans your recovery windows.
        </p>
      </header>

      {freeApp ? null : subState?.isPremium ? (
        <section className="rounded-2xl border border-primary/30 bg-primary/10 p-4">
          <div className="flex items-center gap-3">
            <span className="flex h-10 w-10 items-center justify-center rounded-full bg-primary/20 text-primary">
              <Sparkles className="h-5 w-5" />
            </span>
            <div className="flex-1">
              <p className="text-sm font-semibold capitalize">
                Premium · {subState.tier}
                {subState.status === "trialing" && " (free trial)"}
              </p>
              <p className="text-xs text-muted-foreground">
                {subState.tier === "lifetime"
                  ? "Lifetime access — thank you for being a Founding Member."
                  : subState.cancelAtPeriodEnd && subState.expiresAt
                    ? `Cancels on ${subState.expiresAt.toLocaleDateString()}`
                    : subState.expiresAt
                      ? `Renews on ${subState.expiresAt.toLocaleDateString()}`
                      : "Active"}
              </p>
            </div>
          </div>
          {subState.source === "apple" && (
            // Billed by Apple: only Apple can change or cancel it (app or website).
            <a
              href={APPLE_SUBSCRIPTIONS_URL}
              target="_blank"
              rel="noopener noreferrer"
              onClick={(event) => {
                if (!iapAvailable()) return;
                event.preventDefault(); // Apple's own sheet, over the app
                manageStoreSubscription().catch(() =>
                  toast.error("Open Settings → your name → Subscriptions to manage it."),
                );
              }}
              className="mt-3 flex h-11 w-full items-center justify-center rounded-xl border border-primary/40 bg-card text-xs font-semibold text-primary"
            >
              Manage in App Store subscriptions
            </a>
          )}
          {subState.source !== "apple" && subState.tier !== "lifetime" && inNativeApp && (
            // The Stripe portal can switch or renew plans, so it stays on the website.
            <p className="mt-3 text-xs text-muted-foreground">
              Billing changes aren&apos;t available in the app.
            </p>
          )}
          {subState.source !== "apple" && subState.tier !== "lifetime" && !inNativeApp && (
            <button
              type="button"
              onClick={handleManageSubscription}
              disabled={portalLoading}
              className="mt-3 h-10 w-full rounded-xl border border-primary/40 bg-card text-xs font-semibold text-primary disabled:opacity-60"
            >
              {portalLoading ? "Opening…" : "Manage subscription"}
            </button>
          )}
        </section>
      ) : subState?.billingIssue ? (
        // past_due / unpaid: still a Stripe customer who can be charged again.
        // Never offer "Upgrade" (a second subscription); let them fix the card
        // or cancel in the Stripe portal.
        <section className="rounded-2xl border border-destructive/40 bg-destructive/10 p-4">
          <div className="flex items-center gap-3">
            <span className="flex h-10 w-10 items-center justify-center rounded-full bg-destructive/20 text-destructive">
              <Sparkles className="h-5 w-5" />
            </span>
            <div className="flex-1">
              <p className="text-sm font-semibold capitalize">
                {subState.tier === "free" ? "Your plan" : `Premium · ${subState.tier}`} · Payment
                problem
              </p>
              <p className="text-xs text-muted-foreground">
                {inNativeApp
                  ? "We couldn't charge your card. Billing changes aren't available in the app."
                  : "We couldn't charge your card. Update your payment method to keep Premium, or cancel."}
              </p>
            </div>
          </div>
          {!inNativeApp && (
            <button
              type="button"
              onClick={handleManageSubscription}
              disabled={portalLoading}
              className="mt-3 h-10 w-full rounded-xl border border-destructive/40 bg-card text-xs font-semibold text-destructive disabled:opacity-60"
            >
              {portalLoading ? "Opening…" : "Manage billing"}
            </button>
          )}
        </section>
      ) : (
        <Link
          to="/paywall"
          className="group relative flex items-center justify-between overflow-hidden rounded-2xl border border-primary/30 bg-primary/10 p-4 transition hover:border-primary/60 hover:bg-primary/15 active:scale-[0.99]"
        >
          <span className="pointer-events-none absolute -inset-24 -z-0 rotate-12 bg-gradient-to-r from-transparent via-primary/20 to-transparent opacity-0 transition duration-500 group-hover:opacity-100" />
          <div className="relative flex items-center gap-3">
            <span className="flex h-10 w-10 items-center justify-center rounded-full bg-primary/20 text-primary">
              <Sparkles className="h-5 w-5" />
            </span>
            <div>
              <p className="text-sm font-semibold">RestPilot Premium</p>
              <p className="text-xs text-muted-foreground">See plans, restore purchases or manage a subscription</p>
              <FreeAccessLine className="mt-0.5 text-xs text-primary" />
            </div>
          </div>
          <ChevronRight className="relative h-5 w-5 text-muted-foreground transition group-hover:translate-x-0.5 group-hover:text-primary" />
        </Link>
      )}

      <section className="rounded-2xl border border-border bg-card p-4">
        {userEmail ? (
          <div className="flex items-center justify-between gap-3">
            <div className="flex min-w-0 items-center gap-3">
              <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-secondary text-primary">
                <LogOut className="h-5 w-5" />
              </span>
              <div className="min-w-0">
                <p className="text-sm font-semibold">Signed in</p>
                <p className="truncate text-xs text-muted-foreground">{userEmail}</p>
              </div>
            </div>
            <button
              type="button"
              onClick={handleSignOut}
              className="min-h-11 shrink-0 whitespace-nowrap rounded-full bg-secondary px-4 text-sm font-semibold sm:min-h-0 sm:px-3 sm:py-1.5 sm:text-xs"
            >
              Sign Out
            </button>
          </div>
        ) : (
          <Link to="/auth" className="flex items-center justify-between gap-3">
            <div className="flex items-center gap-3">
              <span className="flex h-9 w-9 items-center justify-center rounded-xl bg-primary/15 text-primary">
                <LogIn className="h-5 w-5" />
              </span>
              <div>
                <p className="text-sm font-semibold">Sign In or create account</p>
                <p className="text-xs text-muted-foreground">Sync your shifts across devices</p>
              </div>
            </div>
            <ChevronRight className="h-5 w-5 text-muted-foreground" />
          </Link>
        )}
      </section>

      {userEmail ? (
        <PasswordChangeCard />
      ) : null}

      <section className="rounded-2xl border border-border bg-card">
        <div className="flex items-center justify-between p-4">
          <div className="flex items-start gap-3">
            <span className="flex h-9 w-9 items-center justify-center rounded-xl bg-secondary text-primary">
              <MapPin className="h-5 w-5" />
            </span>
            <div>
              <p className="text-sm font-semibold">Location</p>
              <p className="text-xs text-muted-foreground">
                {(() => {
                  const l = prefs.locationLabel?.trim() ?? "";
                  const isCoords = /^-?\d+(\.\d+)?\s*,\s*-?\d+(\.\d+)?$/.test(l);
                  return l && !isCoords ? l : "Not set";
                })()}
              </p>
              <p className="mt-0.5 text-[10px] text-muted-foreground/70">
                Used for sunrise/sunset in your light plan.
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={detectLocation}
            disabled={!signedIn}
            className="min-h-11 shrink-0 rounded-full bg-secondary px-4 text-sm font-semibold disabled:opacity-50 sm:min-h-0 sm:px-3 sm:py-1.5 sm:text-xs"
          >
            Detect
          </button>
        </div>
        <div className="flex gap-2 px-4 pb-4">
          <input
            type="text"
            placeholder={
              signedIn ? "Or type a city (e.g. Austin, TX)" : "Sign in to save your location"
            }
            value={cityDraft}
            onChange={(e) => setCityDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                saveCity();
              }
            }}
            disabled={!signedIn}
            className="h-10 flex-1 rounded-xl border border-border bg-input px-3 text-sm disabled:opacity-60"
          />
          <button
            onClick={saveCity}
            disabled={!signedIn || geocoding || !cityDraft.trim()}
            className="rounded-xl bg-primary px-4 text-xs font-semibold text-primary-foreground disabled:opacity-50"
          >
            {geocoding ? "…" : "Save"}
          </button>
        </div>
        {!signedIn && (
          <Link
            to="/auth"
            search={{ return: "/profile" } as never}
            className="mx-4 mb-4 flex items-center justify-between rounded-xl border border-primary/30 bg-primary/10 px-3 py-2 text-xs font-semibold text-primary"
          >
            <span>Sign in to save your location</span>
            <ChevronRight className="h-4 w-4" />
          </Link>
        )}
      </section>

      <EmployersSection />

      <section className="rounded-2xl border border-border bg-card">
        <SliderRow
          icon={<Moon className="h-5 w-5" />}
          label="Wind-down window"
          value={`${prefs.windDownMin} min`}
          input={
            <input
              type="range"
              aria-label="Wind-down window in minutes"
              min={60}
              max={180}
              step={15}
              value={prefs.windDownMin}
              onChange={(e) => update("windDownMin", Number(e.target.value))}
              className="w-full accent-[var(--primary)]"
            />
          }
        />
        <Divider />
        <SliderRow
          icon={<Sun className="h-5 w-5" />}
          label="Target sleep"
          value={`${prefs.sleepHours} hrs`}
          input={
            <input
              type="range"
              aria-label="Target sleep hours"
              min={6}
              max={9}
              step={0.5}
              value={prefs.sleepHours}
              onChange={(e) => update("sleepHours", Number(e.target.value))}
              className="w-full accent-[var(--primary)]"
            />
          }
        />
      </section>

      <RotationSection prefs={prefs} update={update} />

      <section className="rounded-2xl border border-border bg-card">
        <div className="flex flex-col gap-2 p-4">
          <div className="flex items-center gap-3">
            <span className="flex h-9 w-9 items-center justify-center rounded-xl bg-secondary text-primary">
              <Sparkles className="h-5 w-5" />
            </span>
            <div>
              <p className="text-sm font-semibold">Preferred name</p>
              <p className="text-xs text-muted-foreground">
                What RestPilot calls you in briefings, voice, and notifications.
              </p>
            </div>
          </div>
          <input
            type="text"
            placeholder="What should I call you?"
            value={preferredDraft}
            onChange={(e) => setPreferredDraft(e.target.value)}
            onBlur={() => {
              if (preferredDraft !== prefs.preferredName) update("preferredName", preferredDraft);
            }}
            className="h-11 rounded-xl border border-border bg-input px-3 text-sm"
          />
        </div>
      </section>

      <section className="rounded-2xl border border-border bg-card">
        <div className="flex flex-col gap-2 p-4">
          <div className="flex items-center gap-3">
            <span className="flex h-9 w-9 items-center justify-center rounded-xl bg-secondary text-primary">
              <Users className="h-5 w-5" />
            </span>
            <div>
              <p className="text-sm font-semibold">Partner mode</p>
              <p className="text-xs text-muted-foreground">
                Send your sleep windows so they know when to be quiet.
              </p>
            </div>
          </div>
          <input
            type="text"
            placeholder="Your name (shown on the share page)"
            value={partnerDraft}
            onChange={(e) => setPartnerDraft(e.target.value)}
            onBlur={() => {
              if (partnerDraft !== prefs.partnerName) update("partnerName", partnerDraft);
            }}
            className="h-11 rounded-xl border border-border bg-input px-3 text-sm"
          />

          <Link
            to="/share"
            className="flex h-11 items-center justify-center rounded-xl bg-primary/15 text-sm font-semibold text-primary"
          >
            Generate share link
          </Link>
        </div>
      </section>

      <AssistantSettings prefs={prefs} signedIn={signedIn} onChange={update} />

      <VoiceSettings prefs={prefs} signedIn={signedIn} onChange={update} />

      <AppleHealthCard />

      <WearableCard />

      <NotificationsSection signedIn={signedIn} />

      <section className="rounded-2xl border border-border bg-card">
        <Link to="/settings/privacy" className="flex items-center justify-between p-4">
          <div className="flex items-center gap-3">
            <span className="flex h-9 w-9 items-center justify-center rounded-xl bg-secondary text-primary">
              <Shield className="h-5 w-5" />
            </span>
            <div>
              <p className="text-sm font-semibold">Privacy &amp; AI data sharing</p>
              <p className="text-xs text-muted-foreground">
                Choose whether RestPilot may send your data to its AI providers.
              </p>
            </div>
          </div>
          <ChevronRight className="h-5 w-5 text-muted-foreground" />
        </Link>
        <Divider />
        <Link to="/privacy" className="flex items-center justify-between p-4">
          <div className="flex items-center gap-3">
            <span className="flex h-9 w-9 items-center justify-center rounded-xl bg-secondary text-primary">
              <Shield className="h-5 w-5" />
            </span>
            <p className="text-sm font-semibold">Privacy Policy</p>
          </div>
          <ChevronRight className="h-5 w-5 text-muted-foreground" />
        </Link>
        <Divider />
        <Link to="/terms" className="flex items-center justify-between p-4">
          <div className="flex items-center gap-3">
            <span className="flex h-9 w-9 items-center justify-center rounded-xl bg-secondary text-primary">
              <FileText className="h-5 w-5" />
            </span>
            <p className="text-sm font-semibold">Terms of Service</p>
          </div>
          <ChevronRight className="h-5 w-5 text-muted-foreground" />
        </Link>
        <Divider />
        <button
          disabled={exporting}
          onClick={async () => {
            setExporting(true);
            try {
              const out = await exportAccount({ data: undefined });
              const blob = new Blob([JSON.stringify(out, null, 2)], { type: "application/json" });
              const url = URL.createObjectURL(blob);
              const a = document.createElement("a");
              a.href = url;
              a.download = `restpilot-export-${new Date().toISOString().slice(0, 10)}.json`;
              document.body.appendChild(a);
              a.click();
              a.remove();
              URL.revokeObjectURL(url);
              toast.success("Your data export was downloaded.");
            } catch (err) {
              toast.error(err instanceof Error ? err.message : "Export failed.");
            } finally {
              setExporting(false);
            }
          }}
          className="flex w-full items-center justify-between p-4 text-left disabled:opacity-60"
        >
          <div className="flex items-center gap-3">
            <span className="flex h-9 w-9 items-center justify-center rounded-xl bg-secondary text-primary">
              <FileText className="h-5 w-5" />
            </span>
            <div>
              <p className="text-sm font-semibold">
                {exporting ? "Preparing export…" : "Export my data"}
              </p>
              <p className="text-xs text-muted-foreground">
                Download a JSON copy of your account data.
              </p>
            </div>
          </div>
          <ChevronRight className="h-5 w-5 text-muted-foreground" />
        </button>
        <Divider />
        <button
          disabled={purging}
          onClick={async () => {
            if (
              !window.confirm(
                "Erase all long-term AI memory? RestPilot will start fresh and lose personalized context.",
              )
            )
              return;
            setPurging(true);
            try {
              await purgeAiMemory({ data: undefined });
              toast.success("AI memory cleared.");
            } catch (err) {
              toast.error(err instanceof Error ? err.message : "Purge failed.");
            } finally {
              setPurging(false);
            }
          }}
          className="flex w-full items-center justify-between p-4 text-left disabled:opacity-60"
        >
          <div className="flex items-center gap-3">
            <span className="flex h-9 w-9 items-center justify-center rounded-xl bg-secondary text-primary">
              <Sparkles className="h-5 w-5" />
            </span>
            <div>
              <p className="text-sm font-semibold">{purging ? "Clearing…" : "Erase AI memory"}</p>
              <p className="text-xs text-muted-foreground">
                Delete remembered preferences, patterns, and recommendations.
              </p>
            </div>
          </div>
          <ChevronRight className="h-5 w-5 text-muted-foreground" />
        </button>
        <Divider />
        <button
          disabled={deleting}
          onClick={async () => {
            const ok = window.confirm(
              freeApp
                ? "Delete your account?\n\nThis permanently removes your account and the data stored with it. Backups are overwritten within 30 days. Records of past payments, if any, stay with our payment provider, and we keep a log of the emails sent to your address. This cannot be undone."
                : "Delete your account?\n\nThis permanently removes your account and the data stored with it. Backups are overwritten within 30 days. Records of past payments, if any, stay with our payment provider, and we keep a log of the emails sent to your address. This cannot be undone.\n\nSubscribed through the App Store? Deleting your account does not cancel it: cancel in iPhone Settings → your name → Subscriptions.",
            );
            if (!ok) return;
            const sure = window.confirm("Are you absolutely sure? This is final.");
            if (!sure) return;
            const code = window.prompt('Type "DELETE" to confirm:');
            if (code !== "DELETE") {
              toast.error("Account not deleted.");
              return;
            }
            setDeleting(true);
            try {
              await deleteAccount({ data: undefined });
              await queryClient.cancelQueries();
              queryClient.clear();
              await supabase.auth.signOut();
              try {
                localStorage.clear();
                clearPrefsMigrationFlag();
              } catch {
                /* ignore storage clear failures during account delete */
              }
              toast.success("Account deleted.");
              navigate({ to: "/auth", replace: true });
            } catch (err) {
              toast.error(
                err instanceof Error
                  ? err.message
                  : "We couldn't delete your account. Please try again.",
              );
              setDeleting(false);
            }
          }}
          className="flex w-full items-center justify-between p-4 text-left disabled:opacity-60"
        >
          <div className="flex items-center gap-3">
            <span className="flex h-9 w-9 items-center justify-center rounded-xl bg-destructive/15 text-destructive">
              <Trash2 className="h-5 w-5" />
            </span>
            <div>
              <p className="text-sm font-semibold text-destructive">
                {deleting ? "Deleting…" : "Delete Account"}
              </p>
              <p className="text-xs text-muted-foreground">
                Permanently and immediately remove your account and data.
              </p>
            </div>
          </div>
          <ChevronRight className="h-5 w-5 text-muted-foreground" />
        </button>
      </section>

      <p className="text-[10px] leading-relaxed text-muted-foreground/70">{DISCLAIMER}</p>
      {/* App Review 1.4.1: the sources of health advice must be easy to find in the app. */}
      <p className="flex flex-wrap gap-x-4 gap-y-2 text-xs">
        <Link to="/science" className="text-primary underline">
          The research we use
        </Link>
        <Link to="/safety" className="text-primary underline">
          Safety Center
        </Link>
        <Link to="/contact" className="text-primary underline">
          Help &amp; contact
        </Link>
      </p>
    </main>
  );
}

function Divider() {
  return <div className="mx-4 h-px bg-border" />;
}

function EmployersSection() {
  const queryClient = useQueryClient();
  const { data: employers = [] } = useQuery({
    queryKey: ["employers"],
    queryFn: fetchEmployers,
  });
  const [editing, setEditing] = useState<Employer | "new" | null>(null);

  const invalidate = () => {
    queryClient.invalidateQueries({ queryKey: ["employers"] });
    queryClient.invalidateQueries({ queryKey: ["shifts"] });
  };

  return (
    <section className="rounded-2xl border border-border bg-card">
      <div className="flex items-center justify-between p-4">
        <div className="flex items-center gap-3">
          <span className="flex h-9 w-9 items-center justify-center rounded-xl bg-secondary text-primary">
            <Briefcase className="h-5 w-5" />
          </span>
          <div>
            <p className="text-sm font-semibold">Employers</p>
            <p className="text-xs text-muted-foreground">
              {employers.length === 0
                ? "Add your first employer"
                : `${employers.length} employer${employers.length === 1 ? "" : "s"} · used for color coding and AI context`}
            </p>
          </div>
        </div>
        <button
          onClick={() => setEditing("new")}
          aria-label="Add employer"
          className="flex h-9 w-9 items-center justify-center rounded-full bg-primary text-primary-foreground hit-area"
        >
          <PlusIcon className="h-4 w-4" />
        </button>
      </div>
      {employers.length > 0 && (
        <div className="flex flex-col gap-2 px-4 pb-4">
          {employers.map((e) => (
            <button
              key={e.id}
              onClick={() => setEditing(e)}
              className="flex items-center justify-between gap-3 rounded-xl border border-border bg-secondary/40 p-3 text-left active:scale-[0.99]"
            >
              <div className="flex items-center gap-3 min-w-0">
                <span className="h-8 w-8 shrink-0 rounded-lg" style={{ background: e.color }} />
                <div className="min-w-0">
                  <p className="truncate text-sm font-semibold">{e.name}</p>
                  <p className="text-[11px] text-muted-foreground">
                    {e.isDefault ? "Default employer" : "Tap to edit"}
                  </p>
                </div>
              </div>
              {e.isDefault && <Star className="h-4 w-4 text-amber" fill="currentColor" />}
            </button>
          ))}
        </div>
      )}

      {editing && (
        <EmployerEditor
          employer={editing === "new" ? null : editing}
          existingCount={employers.length}
          onClose={() => setEditing(null)}
          onSave={async (patch) => {
            if (editing === "new") {
              await addEmployer(patch);
            } else {
              await updateEmployer(editing.id, patch);
            }
            invalidate();
            setEditing(null);
          }}
          onDelete={
            editing !== "new" && employers.length > 1
              ? async () => {
                  await deleteEmployer(editing.id);
                  invalidate();
                  setEditing(null);
                }
              : undefined
          }
        />
      )}
    </section>
  );
}

function EmployerEditor({
  employer,
  existingCount,
  onClose,
  onSave,
  onDelete,
}: {
  employer: Employer | null;
  existingCount: number;
  onClose: () => void;
  onSave: (patch: { name: string; color: string; isDefault: boolean }) => void | Promise<void>;
  onDelete?: () => void | Promise<void>;
}) {
  const [name, setName] = useState(employer?.name ?? "");
  const [color, setColor] = useState(
    employer?.color ?? EMPLOYER_COLORS[existingCount % EMPLOYER_COLORS.length],
  );
  const [isDefault, setIsDefault] = useState(employer?.isDefault ?? existingCount === 0);

  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center bg-black/60 backdrop-blur-sm">
      <div className="w-full max-w-md rounded-t-3xl border border-border bg-card p-6 pb-[calc(env(safe-area-inset-bottom)+1.5rem)] max-h-[90vh] overflow-y-auto">
        <div className="mb-4 flex items-center justify-between">
          <h3 className="text-xl font-bold">{employer ? "Edit employer" : "Add employer"}</h3>
          <button
            onClick={onClose}
            aria-label="Close"
            className="flex h-9 w-9 items-center justify-center rounded-full bg-secondary text-sm hit-area"
          >
            ✕
          </button>
        </div>

        <label className="flex flex-col gap-1.5">
          <span className="text-xs font-medium text-muted-foreground">Employer name</span>
          <input
            type="text"
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="Hospital, Amazon, Fire Dept…"
            className="h-12 rounded-xl border border-border bg-input px-3 text-base font-medium outline-none focus:border-primary"
          />
        </label>

        <div className="mt-4">
          <p className="mb-2 text-xs font-medium text-muted-foreground">Color</p>
          <div className="flex flex-wrap gap-2">
            {EMPLOYER_COLORS.map((c) => (
              <button
                key={c}
                onClick={() => setColor(c)}
                aria-label={`Pick ${c}`}
                className={`h-9 w-9 rounded-xl border-2 transition ${
                  color === c ? "border-foreground scale-110" : "border-transparent"
                }`}
                style={{ background: c }}
              />
            ))}
          </div>
        </div>

        <label className="mt-4 flex cursor-pointer items-center justify-between rounded-xl bg-secondary/50 p-3">
          <div className="flex items-center gap-2">
            <Star className="h-4 w-4 text-amber" />
            <span className="text-sm font-semibold">Default employer</span>
          </div>
          <input
            type="checkbox"
            checked={isDefault}
            onChange={(e) => setIsDefault(e.target.checked)}
            className="h-5 w-5 accent-[var(--primary)]"
          />
        </label>

        <button
          onClick={() => onSave({ name: name.trim(), color, isDefault })}
          disabled={!name.trim()}
          className="mt-5 h-14 w-full rounded-2xl text-base font-semibold text-primary-foreground shadow-[var(--shadow-glow)] active:scale-[0.99] disabled:opacity-50"
          style={{ background: "var(--gradient-cta)" }}
        >
          Save employer
        </button>

        {onDelete && (
          <button
            onClick={() => {
              if (
                window.confirm(
                  `Delete "${employer?.name}"? Shifts at this employer will lose their tag but remain on your schedule.`,
                )
              ) {
                onDelete();
              }
            }}
            className="mt-3 h-12 w-full rounded-2xl bg-destructive/15 text-sm font-semibold text-destructive"
          >
            Delete employer
          </button>
        )}
      </div>
    </div>
  );
}

function SliderRow({
  icon,
  label,
  value,
  input,
}: {
  icon: React.ReactNode;
  label: string;
  value: string;
  input: React.ReactNode;
}) {
  return (
    <div className="flex flex-col gap-3 p-4">
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-3">
          <span className="flex h-9 w-9 items-center justify-center rounded-xl bg-secondary text-primary">
            {icon}
          </span>
          <p className="text-sm font-semibold">{label}</p>
        </div>
        <span className="text-sm font-semibold text-primary">{value}</span>
      </div>
      {input}
    </div>
  );
}

function ToggleRow({
  icon,
  label,
  desc,
  checked,
  onChange,
}: {
  icon: React.ReactNode;
  label: string;
  desc: string;
  checked: boolean;
  onChange: (v: boolean) => void;
}) {
  return (
    <label className="flex cursor-pointer items-center justify-between gap-3 p-4">
      <div className="flex items-start gap-3">
        <span className="flex h-9 w-9 items-center justify-center rounded-xl bg-secondary text-primary">
          {icon}
        </span>
        <div>
          <p className="text-sm font-semibold">{label}</p>
          <p className="text-xs text-muted-foreground">{desc}</p>
        </div>
      </div>
      <span
        onClick={() => onChange(!checked)}
        className={`relative h-7 w-12 shrink-0 rounded-full transition ${
          checked ? "bg-primary" : "bg-secondary"
        }`}
      >
        <span
          className={`absolute top-0.5 h-6 w-6 rounded-full bg-background shadow transition-all ${
            checked ? "left-[22px]" : "left-0.5"
          }`}
        />
      </span>
    </label>
  );
}

function RotationSection({
  prefs,
  update,
}: {
  prefs: Prefs;
  update: <K extends keyof Prefs>(k: K, v: Prefs[K]) => void;
}) {
  const cw = prefs.cycleWeeks ?? 1;
  const anchorLabel = prefs.cycleAnchor
    ? new Date(prefs.cycleAnchor).toLocaleDateString(undefined, {
        month: "short",
        day: "numeric",
        year: "numeric",
      })
    : "this week";
  function setThisWeekAsA() {
    update("cycleAnchor", mondayIso());
  }
  return (
    <section className="rounded-2xl border border-border bg-card">
      <div className="flex flex-col gap-3 p-4">
        <div>
          <p className="text-sm font-semibold">Rotation length</p>
          <p className="text-xs text-muted-foreground">
            Most jobs repeat every 1 week. Bump this up if your schedule cycles every 2–6 weeks
            (e.g. A/B/C week rotations, 28-day shift patterns).
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          {[1, 2, 3, 4, 5, 6].map((n) => (
            <button
              key={n}
              onClick={() => {
                update("cycleWeeks", n);
                // Without a saved anchor the rotation has no fixed Week A;
                // pin it to this week, which is what the schedule shows now.
                if (n > 1 && !prefs.cycleAnchor) setThisWeekAsA();
              }}
              className={`min-h-11 min-w-[44px] rounded-full border px-3 py-1.5 text-sm font-semibold transition sm:min-h-0 sm:text-xs ${
                cw === n
                  ? "border-transparent bg-primary text-primary-foreground"
                  : "border-border bg-secondary text-foreground"
              }`}
            >
              {n} {n === 1 ? "wk" : "wks"}
            </button>
          ))}
        </div>
        {cw > 1 && (
          <div className="flex items-center justify-between gap-3 rounded-xl bg-secondary/40 p-3">
            <div>
              <p className="text-xs font-semibold">Week A starts</p>
              <p className="text-[11px] text-muted-foreground">{anchorLabel}</p>
            </div>
            <button
              onClick={setThisWeekAsA}
              className="rounded-full border border-border bg-card px-3 py-1.5 text-[11px] font-semibold"
            >
              Reset to this week
            </button>
          </div>
        )}
      </div>
    </section>
  );
}

function PasswordChangeCard() {
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [saving, setSaving] = useState(false);

  async function onSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (password.length < 8) {
      toast.error("Password must be at least 8 characters.");
      return;
    }
    if (password !== confirm) {
      toast.error("Passwords don't match.");
      return;
    }
    setSaving(true);
    try {
      const { error } = await supabase.auth.updateUser({ password });
      if (error) throw error;
      setPassword("");
      setConfirm("");
      toast.success("Password updated.");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Could not update password");
    } finally {
      setSaving(false);
    }
  }

  return (
    <section className="rounded-2xl border border-border bg-card p-4">
      <div className="mb-3 flex items-start gap-3">
        <span className="flex h-9 w-9 items-center justify-center rounded-xl bg-secondary text-primary">
          <Lock className="h-5 w-5" />
        </span>
        <div>
          <p className="text-sm font-semibold">Change password</p>
          <p className="text-xs text-muted-foreground">
            Update the password for this account while signed in.
          </p>
        </div>
      </div>
      <form onSubmit={onSubmit} className="space-y-3">
        <input
          type="password"
          autoComplete="new-password"
          placeholder="New password"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          className="h-11 w-full rounded-xl border border-border bg-secondary/40 px-3 text-sm outline-none focus:border-primary"
        />
        <input
          type="password"
          autoComplete="new-password"
          placeholder="Confirm new password"
          value={confirm}
          onChange={(e) => setConfirm(e.target.value)}
          className="h-11 w-full rounded-xl border border-border bg-secondary/40 px-3 text-sm outline-none focus:border-primary"
        />
        <button
          type="submit"
          disabled={saving || !password || !confirm}
          className="h-10 rounded-full bg-primary px-4 text-xs font-semibold text-primary-foreground disabled:opacity-50 hit-area"
        >
          {saving ? "Saving…" : "Update password"}
        </button>
      </form>
    </section>
  );
}
