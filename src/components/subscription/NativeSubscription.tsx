import { useCallback, useEffect, useRef, useState } from "react";
import { Link, useNavigate } from "@tanstack/react-router";
import { useQueryClient } from "@tanstack/react-query";
import { NativeSubscriptionNotice } from "@/components/native/NativeSubscriptionNotice";
import { supabase } from "@/integrations/supabase/client";
import {
  getEntitlementStatus,
  syncMyStoreEntitlement,
} from "@/lib/entitlements/entitlement.functions";
import type { EntitlementStatus } from "@/lib/entitlements/entitlement.functions";
import { confirmPurchases } from "@/lib/entitlements/store-confirmation";
import { decidePaywall, type ManagePath } from "@/lib/entitlements/paywall-policy";
import type { Entitlement, EntitlementSource } from "@/lib/entitlements/merge";
import {
  nothingSigned,
  type AppStorePlan,
  type SignedPurchases,
} from "@/lib/entitlements/app-store-products";
import {
  buy,
  currentSurface,
  iapAvailable,
  manageStoreSubscription,
  readStore,
  restoreStore,
  storeErrorCode,
  type StoreState,
} from "@/lib/entitlements/iap-bridge";
import { ALWAYS_FREE } from "@/lib/entitlements/access-copy";
import { planReturn } from "@/lib/entitlements/plan-navigation";
import { refreshAIAllowance } from "@/hooks/use-ai-allowance";
import { FreeAccessLine, MY_ACCESS } from "./FreeAccess";
import { toast } from "sonner";

// The plan screen of the iPhone app. Apple sells and bills; the price, the period and the payment sheet are Apple's.
// Shown only in the app with the store plugin. Until the server can record a purchase (iapReady) it is the neutral
// notice, so nobody pays for nothing. It never shows Stripe checkout, a website price, the Stripe portal or a hint to
// buy on the website (App Store Guideline 3.1.1); a website subscriber sees their plan and who bills it.
const PLAN_LABEL: Record<AppStorePlan, string> = { monthly: "Monthly", annual: "Annual" };
const CADENCE: Record<AppStorePlan, string> = { monthly: "month", annual: "year" };

/** Another RestPilot account owns the subscription of this iPhone's Apple Account, or Apple has a purchase that our
 *  server could not be told about. In both cases nothing may be sold here. */
type Hold = "other" | "unreachable" | null;

function formatDate(ms: number | null): string | null {
  return ms === null ? null : new Date(ms).toLocaleDateString();
}

function StatusCard({ entitlement }: { entitlement: Entitlement }) {
  const plan =
    entitlement.plan === "lifetime"
      ? "Lifetime"
      : entitlement.plan
        ? PLAN_LABEL[entitlement.plan]
        : "Premium";
  const until = formatDate(entitlement.expiresAt);
  const detail =
    entitlement.state === "lifetime"
      ? "Lifetime access — thank you for being a Founding Member."
      : // Apple is still trying to take the payment. (A cancelled plan that runs out is "grace" too, but does not renew.)
        entitlement.state === "grace" && entitlement.willRenew && entitlement.source === "apple"
        ? `Apple could not take the payment${until ? `. Premium stays open until ${until}` : ""}. Check your payment method with Manage subscription.`
        : entitlement.willRenew && until
          ? `${entitlement.state === "trialing" ? "Free trial · first charge" : "Renews"} on ${until}`
          : until
            ? `Access continues until ${until}. It will not renew.`
            : "Active";
  return (
    <section className="rounded-2xl border border-primary/30 bg-primary/10 p-5" aria-live="polite">
      <p className="text-sm font-semibold">
        RestPilot Premium · {plan}
        {entitlement.state === "trialing" ? " (free trial)" : ""}
      </p>
      <p className="mt-1 text-sm text-muted-foreground">{detail}</p>
    </section>
  );
}

function ManageRow({
  source,
  path,
  onManage,
}: {
  source: EntitlementSource;
  path: ManagePath;
  onManage: () => void;
}) {
  if (source === "apple") {
    return (
      <div className="rounded-2xl border border-border bg-card p-4 text-sm">
        <p className="font-semibold">Billed by Apple</p>
        <p className="mt-1 text-muted-foreground">
          Change or cancel in Settings → your name → Subscriptions, or below. Cancel at least 24
          hours before renewal to avoid the next charge.
        </p>
        <button
          type="button"
          onClick={onManage}
          className="mt-3 inline-flex min-h-11 items-center justify-center rounded-full border border-border px-5 font-semibold"
        >
          Manage subscription
        </button>
      </div>
    );
  }
  // Website (Stripe) billing: plain text only inside the app, never a link
  // or button to the website (Guideline 3.1.1 outside the US storefront).
  void path;
  return (
    <div className="rounded-2xl border border-border bg-card p-4 text-sm">
      <p className="font-semibold">Billed through the RestPilot website</p>
      <p className="mt-1 text-muted-foreground">
        Your subscription is billed through your RestPilot web account. Billing changes aren&apos;t
        available in the app.
      </p>
    </div>
  );
}

function PurchaseTerms() {
  return (
    <div className="rounded-xl border border-border bg-card/40 p-4 text-[11px] leading-relaxed text-muted-foreground">
      <p className="font-semibold text-foreground">Billing &amp; renewal</p>
      <ul className="mt-2 list-disc space-y-1 pl-4">
        <li>Payment is charged to your Apple Account when you confirm the purchase.</li>
        <li>
          The subscription renews automatically at the price shown unless it is canceled at least 24
          hours before the end of the current period.
        </li>
        <li>
          Manage or cancel any time in Settings → your name → Subscriptions. Access continues to the
          end of the paid period.
        </li>
        <li>
          See the{" "}
          <Link to="/legal/terms" className="text-primary underline">
            Terms of Use
          </Link>
          , the{" "}
          <Link to="/legal/subscription" className="text-primary underline">
            Subscription Terms
          </Link>{" "}
          and the{" "}
          <Link to="/legal/privacy" className="text-primary underline">
            Privacy Policy
          </Link>
          .
        </li>
      </ul>
    </div>
  );
}

export function NativeSubscription() {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  // Each account transition gets a new identity, including A → B → A.
  const [account, setAccount] = useState<{ id: string | null }>();
  const currentAccount = useRef(account);
  const userId = account?.id;
  const isCurrent = useCallback(() => !!account && currentAccount.current === account, [account]);
  const stillSignedIn = useCallback(async () => {
    const { data, error } = await supabase.auth.getSession();
    return !error && !!userId && data.session?.user.id === userId && isCurrent();
  }, [userId, isCurrent]);
  const [status, setStatus] = useState<EntitlementStatus | null>(null);
  const [store, setStore] = useState<StoreState | "loading" | "error">("loading");
  const [hold, setHold] = useState<Hold>(null);
  // What Apple signed last: kept so that only our server is asked again, never Apple.
  const signed = useRef<SignedPurchases | null>(null);
  const [busy, setBusy] = useState<null | "purchase" | "restore" | "confirm">(null);
  const [message, setMessage] = useState<string | null>(null);

  useEffect(() => {
    // INITIAL_SESSION also supplies the initial identity without a racing read.
    const { data } = supabase.auth.onAuthStateChange((_e, session) => {
      const id = session?.user.id ?? null;
      if (currentAccount.current?.id === id) return;
      currentAccount.current = { id };
      setAccount(currentAccount.current);
      setBusy(null);
      setStatus(null);
      setStore("loading");
      setHold(null);
      setMessage(null);
      signed.current = null;
    });
    return () => {
      currentAccount.current = undefined;
      data.subscription.unsubscribe();
    };
  }, []);

  /** Tells our server what Apple signed. Answers null when the account changed meanwhile. */
  const confirm = useCallback(
    async (purchases: SignedPurchases) => {
      signed.current = purchases;
      const answer = await confirmPurchases(
        () => syncMyStoreEntitlement({ data: purchases }),
        stillSignedIn,
      );
      if (!answer || !isCurrent()) return null;
      if ("status" in answer) setStatus(answer.status);
      const holds = purchases.held.length > 0;
      setHold(
        answer.result === "other"
          ? "other"
          : answer.result === "unreachable" && holds
            ? "unreachable"
            : null,
      );
      if (answer.result === "active") {
        void queryClient.invalidateQueries({ queryKey: ["subscription-state"] });
        void queryClient.invalidateQueries({ queryKey: MY_ACCESS });
        void refreshAIAllowance();
      }
      return answer.result;
    },
    [queryClient, stillSignedIn, isCurrent],
  );

  const load = useCallback(async () => {
    setStatus(null);
    setStore("loading");
    setHold(null);
    let next: EntitlementStatus;
    try {
      next = await getEntitlementStatus();
    } catch {
      next = { error: "Subscription status is unavailable. Please try again." };
    }
    if (!isCurrent()) return;
    if (!("entitlement" in next) || !next.iapReady || !iapAvailable()) return setStatus(next);
    try {
      const read = await readStore();
      if (!isCurrent()) return;
      // A purchase the server may not know yet comes first: nobody is offered a plan they already pay for.
      if (!nothingSigned(read.purchases)) await confirm(read.purchases);
      if (!isCurrent()) return;
      setStore(read);
    } catch {
      if (!isCurrent()) return;
      setStore("error");
    }
    setStatus((known) => known ?? next);
  }, [confirm, isCurrent]);

  useEffect(() => {
    if (userId) void load();
  }, [userId, load]);

  if (userId === undefined)
    return <p className="px-5 py-16 text-center text-muted-foreground">Loading…</p>;
  if (userId === null) {
    return (
      <section className="mx-auto w-full max-w-xl px-5 py-16">
        <h1 className="text-3xl font-semibold">RestPilot Premium</h1>
        <p className="mt-4 text-muted-foreground">
          Sign in first so your subscription is linked to your RestPilot account on every device.
        </p>
        <Link
          to="/auth"
          search={{ return: "/paywall" }}
          className="mt-8 inline-flex min-h-12 items-center justify-center rounded-full bg-primary px-6 font-semibold text-primary-foreground"
        >
          Sign in
        </Link>
      </section>
    );
  }

  // The server cannot record a purchase yet: the neutral screen. Nothing can be bought.
  if (status && "entitlement" in status && !status.iapReady) return <NativeSubscriptionNotice />;

  const entitlement = status && "entitlement" in status ? status.entitlement : null;
  const canIap = iapAvailable() && !!entitlement;
  const decision = decidePaywall({
    surface: currentSurface(),
    iapAvailable: canIap,
    storefront: null,
    // No link to buy on the website, in any storefront (owner decision).
    usExternalLinkEnabled: false,
    webCheckoutEnabled: false,
    entitlement,
  });

  /** After buying: back to where they were, with the feature open. Without such a place, the plan is shown here. */
  function finish() {
    toast.success("RestPilot Premium is active. Thank you.");
    const from = planReturn(new URLSearchParams(window.location.search).get("from"));
    if (from) void navigate({ to: from as never, replace: true });
  }

  async function onBuy(plan: AppStorePlan) {
    const product =
      typeof store === "object" ? store.products.find((p) => p.plan === plan) : undefined;
    if (!product || busy || !userId || !isCurrent()) return;
    setBusy("purchase");
    setMessage(null);
    try {
      // Someone may have subscribed on the website or another phone meanwhile: ask right before Apple's sheet opens.
      const latest = await getEntitlementStatus();
      if (!(await stillSignedIn())) return;
      if (
        !("entitlement" in latest) ||
        !latest.iapReady ||
        latest.entitlement.active ||
        latest.entitlement.stripeBillingIssue
      ) {
        setStatus(latest);
        setMessage(
          "error" in latest
            ? latest.error
            : latest.entitlement.active
              ? "You already have RestPilot Premium."
              : "A new subscription can't be started right now.",
        );
        return;
      }
      const result = await buy(product.id, userId);
      if (!isCurrent()) return;
      if (result.outcome === "cancelled") return;
      if (result.outcome === "pending") {
        setMessage(
          "Your purchase is waiting for approval. Premium opens by itself once it is approved.",
        );
        return;
      }
      const confirmed = await confirm(result.purchases);
      if (confirmed === "active") finish();
      // Apple said "bought"; our server not agreeing is our problem to clear up, never a reason to sell again.
      else if (confirmed === "nothing") setHold("unreachable");
    } catch (error) {
      if (!isCurrent()) return;
      const code = storeErrorCode(error);
      setMessage(
        code === "OFFLINE"
          ? "The App Store can't be reached. Check your connection and try again."
          : code === "UNAVAILABLE"
            ? "This plan isn't available right now. Please try again later."
            : code === "BUSY"
              ? "Another App Store window is still open."
              : "The purchase wasn't completed. If Apple shows a charge, tap Restore purchases before trying again.",
      );
    } finally {
      if (isCurrent()) setBusy(null);
    }
  }

  async function onRestore() {
    if (busy || !isCurrent()) return;
    setBusy("restore");
    setMessage(null);
    try {
      const read = await restoreStore();
      if (!(await stillSignedIn())) return;
      const result = nothingSigned(read.purchases) ? "nothing" : await confirm(read.purchases);
      if (!isCurrent()) return;
      setStore(read);
      if (result === "active") setMessage("Purchases restored. RestPilot Premium is active.");
      if (result === "unreachable" && read.purchases.held.length === 0)
        setMessage("We couldn't check with our server. Check your connection and try again.");
      if (result === "nothing")
        setMessage("No active App Store subscription was found for this Apple Account.");
    } catch (error) {
      if (!isCurrent() || storeErrorCode(error) === "CANCELLED") return;
      setMessage("Restore didn't complete. Check your connection and try again.");
    } finally {
      if (isCurrent()) setBusy(null);
    }
  }

  async function onCheckAgain() {
    if (busy || !signed.current || !isCurrent()) return;
    setBusy("confirm");
    if ((await confirm(signed.current)) === "active") finish();
    if (isCurrent()) setBusy(null);
  }

  function onManage() {
    setMessage(null);
    manageStoreSubscription().catch(() => {
      if (isCurrent()) setMessage("Open Settings → your name → Subscriptions to manage it.");
    });
  }

  const sellable = decision.view === "purchase" && !hold;

  return (
    <section
      aria-label="RestPilot Premium"
      className="mx-auto flex w-full max-w-xl flex-col gap-5 px-5 py-12"
    >
      <header>
        <p className="text-xs font-semibold uppercase tracking-[0.2em] text-primary">
          RestPilot Premium
        </p>
        <h1 className="mt-3 text-3xl font-semibold" style={{ fontFamily: "var(--font-display)" }}>
          Your plan
        </h1>
        <FreeAccessLine className="mt-2 text-sm text-muted-foreground" />
      </header>

      {status && "error" in status && (
        <div className="rounded-2xl border border-border bg-card p-4 text-sm">
          <p>{status.error}</p>
          <button
            type="button"
            onClick={() => void load()}
            className="mt-3 min-h-11 rounded-full border border-border px-5 font-semibold"
          >
            Try again
          </button>
        </div>
      )}

      {decision.view === "loading" && !(status && "error" in status) && (
        <p className="text-muted-foreground" aria-live="polite">
          Checking your subscription…
        </p>
      )}

      {decision.view === "status" && entitlement && (
        <>
          <StatusCard entitlement={entitlement} />
          {decision.duplicateBillingWarning && (
            <p
              role="alert"
              className="rounded-2xl border border-destructive/40 bg-destructive/10 p-4 text-sm"
            >
              You have more than one renewing RestPilot subscription. Cancel one of them so you are
              not charged twice.
            </p>
          )}
          {decision.manage.map((m) => (
            <ManageRow key={m.source} source={m.source} path={m.path} onManage={onManage} />
          ))}
        </>
      )}

      {decision.view === "billing_issue" && (
        <>
          <section
            role="alert"
            className="rounded-2xl border border-destructive/40 bg-destructive/10 p-5 text-sm"
          >
            <p className="font-semibold">Payment problem with your RestPilot web subscription</p>
            <p className="mt-1 text-muted-foreground">
              It can still renew once the payment is fixed, so a second subscription can&apos;t be
              started here.
            </p>
          </section>
          {decision.manage.map((m) => (
            <ManageRow key={m.source} source={m.source} path={m.path} onManage={onManage} />
          ))}
        </>
      )}

      {decision.view === "purchase" && hold && (
        <section role="alert" className="rounded-2xl border border-border bg-card p-5 text-sm">
          {hold === "other" ? (
            <>
              <p className="font-semibold">This Apple Account already pays for RestPilot Premium</p>
              <p className="mt-1 text-muted-foreground">
                The subscription belongs to another RestPilot account. Sign in with that account to
                use it. Buying again here would not add anything.
              </p>
              <button
                type="button"
                onClick={onManage}
                className="mt-3 min-h-11 rounded-full border border-border px-5 font-semibold"
              >
                Manage subscription
              </button>
            </>
          ) : (
            <>
              <p className="font-semibold">Apple has your purchase</p>
              <p className="mt-1 text-muted-foreground">
                We couldn&apos;t confirm it with our server yet. You don&apos;t need to buy again:
                Premium opens as soon as the connection works.
              </p>
              <button
                type="button"
                onClick={() => void onCheckAgain()}
                disabled={busy !== null}
                className="mt-3 min-h-11 rounded-full border border-border px-5 font-semibold disabled:opacity-60"
              >
                {busy === "confirm" ? "Checking…" : "Check again"}
              </button>
            </>
          )}
        </section>
      )}

      {sellable && (
        <>
          <p className="text-sm text-muted-foreground">
            Premium keeps the AI sleep coach, spoken answers and live voice conversations open, with
            a larger allowance. {ALWAYS_FREE}
          </p>
          {store === "loading" ? (
            <p className="text-muted-foreground" aria-live="polite">
              Loading plans…
            </p>
          ) : store === "error" || store.products.length === 0 ? (
            <div className="text-sm text-muted-foreground">
              <p>The App Store plans can&apos;t be loaded right now.</p>
              <button
                type="button"
                onClick={() => void load()}
                className="mt-3 min-h-11 rounded-full border border-border px-5 font-semibold text-foreground"
              >
                Try again
              </button>
            </div>
          ) : (
            <>
              {!store.canPay && (
                <p className="text-sm">Purchases are switched off on this iPhone (Screen Time).</p>
              )}
              <div className="grid gap-3">
                {(["monthly", "annual"] as const).map((plan) => {
                  const product = store.products.find((p) => p.plan === plan);
                  return product ? (
                    <button
                      key={plan}
                      type="button"
                      disabled={busy !== null || !store.canPay}
                      onClick={() => void onBuy(plan)}
                      className="flex min-h-16 flex-col items-start rounded-2xl border border-border bg-card p-4 text-left disabled:opacity-60"
                    >
                      <span className="font-semibold">
                        {PLAN_LABEL[plan]} · {product.price} / {CADENCE[plan]}
                      </span>
                      <span className="text-xs text-muted-foreground">
                        {product.price} every {CADENCE[plan]} until you cancel
                      </span>
                    </button>
                  ) : null;
                })}
              </div>
              <PurchaseTerms />
              <button
                type="button"
                onClick={onManage}
                className="min-h-11 self-start text-sm font-semibold text-primary underline"
              >
                Manage subscription
              </button>
            </>
          )}
        </>
      )}

      {decision.view === "unavailable" && (
        <p className="text-muted-foreground">
          Purchases are not available in this version of the app.
        </p>
      )}

      {decision.restore && decision.view !== "loading" && (
        <button
          type="button"
          onClick={() => void onRestore()}
          disabled={busy !== null}
          className="min-h-11 self-start text-sm font-semibold text-primary underline disabled:opacity-60"
        >
          {busy === "restore" ? "Restoring…" : "Restore purchases"}
        </button>
      )}

      {message && (
        <p role="status" className="text-sm">
          {message}
        </p>
      )}
    </section>
  );
}
