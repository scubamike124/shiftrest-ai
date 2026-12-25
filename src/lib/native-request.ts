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
