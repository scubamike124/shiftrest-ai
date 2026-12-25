// Wake alarms in the iPhone app.
//
// The app has none. An alarm here is a timer in the page (foreground.ts) plus
// Web Push, which does not exist inside the app shell: with the app closed or
// the phone locked nothing rings. A local notification is no substitute, because
// iOS keeps it silent when the ring switch is off or a Sleep Focus is on, which
// is exactly when someone relies on it. So the app offers no alarm and says
// what to use instead. The website is unchanged.

import { isNativeApp } from "@/lib/native-app";

export const APP_ALARM_NOTICE =
  "I can't set a wake alarm in this app. Please use the Clock app on your iPhone, so it rings even when your phone is locked or silent.";

/** The notice to show instead of an alarm action, or null when alarms are offered. */
export function alarmNotice(): string | null {
  return isNativeApp() ? APP_ALARM_NOTICE : null;
}
