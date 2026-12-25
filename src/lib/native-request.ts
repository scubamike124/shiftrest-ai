// Server side of the app-shell detection, without React, so API routes can use
// it. The client side and the full explanation are in native-app.ts.

/** Appended to the User-Agent by the app shell (ios-app/capacitor.config.json). */
export const NATIVE_APP_UA_TOKEN = "RestPilotApp/";
/** Attached by the client to every server-function call made in the app. */
export const NATIVE_APP_HEADER = "x-restpilot-native-app";

/** Does this request come from the app shell? (Spoofable; see native-app.ts.) */
export function isNativeAppRequest(headers: Headers | null | undefined): boolean {
  if (!headers) return false;
  if (headers.get(NATIVE_APP_HEADER) === "1") return true;
  return (headers.get("user-agent") ?? "").includes(NATIVE_APP_UA_TOKEN);
}

/** Website-only pages. The app opens on sign-in (or Home when signed in) and
 *  never shows the marketing pages, the offer to sell the business or the
 *  website's plans and prices. */
const WEBSITE_ONLY_PATHS: ReadonlySet<string> = new Set([
  "/",
  "/features",
  "/for-sale",
  "/legal/subscription",
]);

/** The plan pages: website-only too, until the app sells through the App Store. */
const PLAN_PATHS: ReadonlySet<string> = new Set(["/pricing", "/paywall"]);

export function isWebsiteOnlyPath(pathname: string, appSells = false): boolean {
  const path = pathname.replace(/(.)\/+$/, "$1");
  return WEBSITE_ONLY_PATHS.has(path) || (!appSells && PLAN_PATHS.has(path));
}

/**
 * Server: where a page request from the app for a website-only page goes, or
 * null. The page itself also redirects (__root.tsx), but only once it has
 * loaded: on a slow connection the marketing page would show first. The plan
 * pages are left to the page: their server HTML is neutral, and the iPhone
 * build's own check (ios-internal.yml) requires them to answer 200.
 */
export function appPageRedirect(request: Request): string | null {
  if (request.method !== "GET" || !isNativeAppRequest(request.headers)) return null;
  return isWebsiteOnlyPath(new URL(request.url).pathname, true) ? "/dashboard" : null;
}
