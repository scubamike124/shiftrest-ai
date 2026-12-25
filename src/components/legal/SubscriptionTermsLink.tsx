import { Link } from "@tanstack/react-router";
import { useIsNativeApp } from "@/lib/native-app";

/** "Subscription Terms" inside another legal document: a link on the website,
 *  plain text in the iPhone app, which sells nothing and does not show the page
 *  that describes the website's plans and prices. */
export function SubscriptionTermsLink() {
  return useIsNativeApp() ? (
    <>Subscription Terms</>
  ) : (
    <Link to="/legal/subscription">Subscription Terms</Link>
  );
}
