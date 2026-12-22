import { useEffect, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { supabase } from "@/integrations/supabase/client";
import { directAppleEnabled } from "@/lib/billing-flags";
import { currentSurface } from "@/lib/entitlements/iap-bridge";
import { restoreFailureMessage } from "@/lib/entitlements/restore-messages";

type Bridge = {
  PluginHeaders?: { name: string }[];
  nativePromise: (
    plugin: string,
    method: string,
    args: { userId: string },
  ) => Promise<{ transaction?: string; empty?: boolean }>;
};

function bridge() {
  if (
    !directAppleEnabled() ||
    typeof window === "undefined" ||
    window.top !== window ||
    location.origin !== "https://restpilotai.com" ||
    currentSurface() !== "ios"
  )
    return;
  const cap = (window as unknown as { Capacitor?: Bridge }).Capacitor;
  if (
    typeof cap?.nativePromise === "function" &&
    cap.PluginHeaders?.some((p) => p.name === "RestPilotStoreKit")
  )
    return cap;
}

export function storeKitAvailable() {
  return !!bridge();
}

export function StoreKitRestore({ observe = false }: { observe?: boolean }) {
  const client = useQueryClient();
  const [user, setUser] = useState<string>();
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const pending = useRef(false);
  const generation = useRef(0);
  const cap = bridge();
  useEffect(() => {
    if (!cap) return;
    const { data } = supabase.auth.onAuthStateChange((event, session) => {
      if (event === "TOKEN_REFRESHED") return;
      generation.current++;
      setUser(session?.user.id);
      setMessage("");
    });
    return () => {
      generation.current++;
      data.subscription.unsubscribe();
    };
  }, [cap]);
  useEffect(() => {
    if (!observe || !cap || !user) return;
    const sync = () => void check(false);
    window.addEventListener("restpilotStoreChanged", sync);
    sync();
    return () => window.removeEventListener("restpilotStoreChanged", sync);
  }, [cap, user, observe]);

  async function check(restore: boolean) {
    if (!cap || !user || pending.current) return;
    pending.current = true;
    const version = generation.current;
    setBusy(true);
    setMessage("");
    let failedStatus: number | null = null;
    try {
      const result = await cap.nativePromise("RestPilotStoreKit", restore ? "restore" : "current", {
        userId: user,
      });
      if (version !== generation.current) return;
      if (result.empty) {
        if (restore)
          setMessage("No current RestPilot subscription was found on this Apple Account.");
        return;
      }
      if (!result.transaction) throw Error();
      const {
        data: { session },
      } = await supabase.auth.getSession();
      if (version !== generation.current || session?.user.id !== user) return;
      const response = await fetch("/api/storekit", {
        method: "POST",
        redirect: "error",
        cache: "no-store",
        headers: {
          Authorization: "Bearer " + session.access_token,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ transaction: result.transaction }),
      });
      if (!response.ok) {
        failedStatus = response.status;
        throw Error();
      }
      const status = await response.json();
      if (version !== generation.current) return;
      if (status.sandbox === true) {
        setMessage("Test subscription verified. Your live plan is unchanged.");
        return;
      }
      await client.invalidateQueries({ queryKey: ["subscription-state"] });
      if (version === generation.current && restore)
        setMessage(
          status.active === true
            ? "Subscription verified."
            : "No active subscription could be confirmed.",
        );
    } catch {
      if (version === generation.current && restore)
        setMessage(restoreFailureMessage(failedStatus));
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }
  if (observe || !cap || !user) return null;
  return (
    <div>
      <button
        type="button"
        className="min-h-11 text-sm font-medium text-primary"
        disabled={busy}
        onClick={() => void check(true)}
      >
        Restore purchases
      </button>
      {message && (
        <p role="status" className="text-sm text-muted-foreground">
          {message}
        </p>
      )}
    </div>
  );
}
