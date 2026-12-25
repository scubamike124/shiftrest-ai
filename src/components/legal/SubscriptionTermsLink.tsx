import { Link } from "@tanstack/react-router";
import { iapAvailable } from "@/lib/entitlements/iap-bridge";
import { useIsNativeApp } from "@/lib/native-app";

/** "Subscription Terms" inside another legal document: a link on the website
 *  and in an app build that sells Premium through Apple; plain text in a build
 *  that does not sell, which does not show that page. */
export function SubscriptionTermsLink() {
  return useIsNativeApp() && !iapAvailable() ? (
    <>Subscription Terms</>
  ) : (
    <Link to="/legal/subscription">Subscription Terms</Link>
  );
}
