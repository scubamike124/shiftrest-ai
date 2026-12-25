import { useEffect, useState } from "react";
import { useNavigate } from "@tanstack/react-router";
import { useQueryClient } from "@tanstack/react-query";
import { supabase } from "@/integrations/supabase/client";
import { syncMyStoreEntitlement } from "@/lib/entitlements/entitlement.functions";
import { iapAvailable, onStoreChanged, readStore } from "@/lib/entitlements/iap-bridge";
import { OFFER_FREE_ACCESS, OPEN_PLANS } from "@/lib/entitlements/plan-navigation";
import { createStoreSync } from "@/lib/entitlements/store-resync";
import { FreeAccessSheet, MY_ACCESS } from "./FreeAccess";

/** Mounted once for signed-in people. Keeps the server in step with the App Store (store-resync.ts), and takes someone
 *  from a closed feature to the plans or to the note that starts the free 24 hours. Shows nothing by itself. */
export function StoreEntitlementResync() {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const [userId, setUserId] = useState<string | null>(null);
  const [offer, setOffer] = useState(false);
  useEffect(() => {
    // INITIAL_SESSION brings the first identity.
    const { data } = supabase.auth.onAuthStateChange((_e, session) =>
      setUserId(session?.user.id ?? null),
    );
    return () => data.subscription.unsubscribe();
  }, []);
  useEffect(() => {
    if (!userId || !iapAvailable()) return;
    const sync = createStoreSync({
      available: iapAvailable,
      read: async () => (await readStore()).purchases,
      sync: (purchases) => syncMyStoreEntitlement({ data: purchases }),
      now: Date.now,
    });
    const run = (given?: Parameters<typeof sync>[0]) =>
      void sync(given).then((outcome) => {
        if (outcome !== "synced") return;
        void queryClient.invalidateQueries({ queryKey: ["subscription-state"] });
        void queryClient.invalidateQueries({ queryKey: MY_ACCESS });
      });
    const onVisible = () => {
      if (document.visibilityState === "visible") run();
    };
    run();
    const stop = onStoreChanged(run);
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      stop();
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [userId, queryClient]);
  useEffect(() => {
    const plans = (event: Event) => {
      event.preventDefault();
      void navigate({
        to: "/paywall",
        search: { from: (event as CustomEvent<{ from?: string }>).detail?.from },
      });
    };
    const free = (event: Event) => {
      event.preventDefault();
      setOffer(true);
    };
    window.addEventListener(OPEN_PLANS, plans);
    window.addEventListener(OFFER_FREE_ACCESS, free);
    return () => {
      window.removeEventListener(OPEN_PLANS, plans);
      window.removeEventListener(OFFER_FREE_ACCESS, free);
    };
  }, [navigate]);
  return <FreeAccessSheet open={offer} onClose={() => setOffer(false)} />;
}
