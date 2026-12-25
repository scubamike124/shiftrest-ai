import { lazy, Suspense } from "react";
import { iapAvailable } from "@/lib/entitlements/iap-bridge";

const NativeSubscription = lazy(() =>
  import("./NativeSubscription").then((m) => ({ default: m.NativeSubscription })),
);

// What /paywall and /pricing show inside the iPhone app. Rendered only once
// useIsNativeApp() is true (after hydration), so reading window here is safe.
// Without VITE_REVENUECAT_IOS_API_KEY or the native Purchases plugin the app is
// a free app: it has no plans, so the root sends these pages Home (__root.tsx)
// and nothing mentions a purchase (Guideline 3.1.1). With both, the App Store paywall, which itself
// shows a neutral notice until the server reports IAP ready.
export function AppSubscriptionScreen() {
  if (!iapAvailable()) return null;
  return (
    <Suspense fallback={<p className="px-5 py-16 text-center text-muted-foreground">Loading…</p>}>
      <NativeSubscription />
    </Suspense>
  );
}
