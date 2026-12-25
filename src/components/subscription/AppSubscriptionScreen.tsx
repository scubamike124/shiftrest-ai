import { lazy, Suspense } from "react";
import { iapAvailable } from "@/lib/entitlements/iap-bridge";

const NativeSubscription = lazy(() =>
  import("./NativeSubscription").then((m) => ({ default: m.NativeSubscription })),
);

// What /paywall and /pricing show inside the iPhone app. Rendered only once
// useIsNativeApp() is true (after hydration), so reading window here is safe.
// A build without the store plugin has no plans: the root sends these pages Home (__root.tsx) and nothing mentions a
// purchase (Guideline 3.1.1). With it, Apple's plans, or a neutral notice until the server can record a purchase.
export function AppSubscriptionScreen() {
  if (!iapAvailable()) return null;
  return (
    <Suspense fallback={<p className="px-5 py-16 text-center text-muted-foreground">Loading…</p>}>
      <NativeSubscription />
    </Suspense>
  );
}
