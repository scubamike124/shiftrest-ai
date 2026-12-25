// Every sentence about the 24 hours of free access and what Premium adds, for the website and the app.
// Pure: no network, no DOM. The rule itself is public.app_access in the database (docs/storekit).
//
// Not called a "trial": at Apple that word means a subscription that starts charging by itself. Nothing here does.

export type NoAccessReason = "not_started" | "ended" | "used_before";

/**
 * What talking is called in every text that offers it. While the live voice is switched off for customers
 * (LIVE_VOICE_OPEN, lib/live/live-access.server.ts) this says what they have today; a test ties the two together.
 */
export const VOICE_OFFER = "spoken answers and live voice conversations";
export const VOICE_OFFER_TITLE = VOICE_OFFER[0].toUpperCase() + VOICE_OFFER.slice(1);

/** What the AI needs Premium (or the running 24 hours) for, and what never does. */
export const FREE_ACCESS_INCLUDES =
  `the AI sleep coach, ${VOICE_OFFER}, within fair-use limits`;
export const ALWAYS_FREE =
  "Your account, shift planner, sleep log, history, settings and sleep sounds stay free, and everything you saved stays.";

export const FREE_ACCESS_NOTE = {
  title: "24 hours of full access, free",
  includes: `Try everything in Premium: ${FREE_ACCESS_INCLUDES}.`,
  nothingCharged:
    "No payment details, nothing to cancel, and nothing renews. You get it once, starting when you tap the button.",
  afterwards: `Afterwards, y${ALWAYS_FREE.slice(1)}`,
  start: "Start my 24 hours",
  later: "Not now",
} as const;

/** Website: what a new visitor gets. */
export const FREE_START =
  "Start with 24 hours of full access, free. No payment details, and nothing renews. Your planner, sleep log and sounds stay free afterwards.";

/** The quiet line while the 24 hours run. */
export function freeAccessLine(
  endsAt: string,
  options: { locale?: string; timeZone?: string } = {},
): string {
  const end = new Date(endsAt);
  const day = end.toLocaleDateString(options.locale, {
    weekday: "long",
    timeZone: options.timeZone,
  });
  const time = end
    .toLocaleTimeString(options.locale, {
      hour: "numeric",
      minute: "2-digit",
      timeZone: options.timeZone,
    })
    .replace(/[\u202f\u00a0]/g, " ");
  return `Full access, free until ${day} at ${time}.`;
}

/** The whole offer in one table: free, the first 24 hours, Premium. */
export const PLAN_TABLE: readonly {
  label: string;
  free: boolean;
  day: string | boolean;
  premium: string | boolean;
}[] = [
  { label: "Shift planner, sleep windows and recovery plan", free: true, day: true, premium: true },
  { label: "Sleep log, history and sleep sounds", free: true, day: true, premium: true },
  { label: "Reminders, settings, export and deletion", free: true, day: true, premium: true },
  { label: "Crisis help", free: true, day: true, premium: true },
  {
    label: "AI sleep coach, brief, insights and shift-swap advice",
    free: false,
    day: "Within limits",
    premium: "Larger allowance",
  },
  {
    label: VOICE_OFFER_TITLE,
    free: false,
    day: "Within limits",
    premium: "Larger allowance",
  },
];

/** Why an AI feature is closed, and what is still open. `sells`: this screen can offer Premium. */
export function noAccessCopy(
  reason: NoAccessReason,
  sells: boolean,
): { title: string; description: string } {
  if (reason === "not_started")
    return {
      title: "Start your free 24 hours to use this.",
      description: `They include ${FREE_ACCESS_INCLUDES}. No payment details, and nothing renews.`,
    };
  return {
    title:
      reason === "ended"
        ? "Your free 24 hours are over."
        : "Your free 24 hours were already used with another account.",
    description: `${sells ? `AI coaching, ${VOICE_OFFER} are part of RestPilot Premium.` : `AI coaching, ${VOICE_OFFER} are closed now.`} ${ALWAYS_FREE}`,
  };
}

export const OPEN_FREE_ACCESS_MESSAGES = {
  paused:
    "Free access can't be started right now. Please try again tomorrow: your 24 hours are still yours.",
  unconfirmed: "Please confirm your email address first, then start your 24 hours.",
  failed: "That didn't work. Check your connection and try again: your 24 hours have not started.",
} as const;

/** The server's answer to an AI request from an account without access (HTTP 403). */
export const PREMIUM_REQUIRED = "premium_required";
export function accessEndedBody(access: { reason: NoAccessReason }) {
  // `error` is for old clients that show it as it is: no word about buying, they may run inside the app.
  const { title, description } = noAccessCopy(access.reason, false);
  return { error: `${title} ${description}`, code: PREMIUM_REQUIRED, reason: access.reason };
}

/** The free 24 hours are running, but their AI allowance is used up (HTTP 429). Nothing frees up later. */
export const FREE_ACCESS_LIMIT = "free_access_limit";
export function freeAccessLimitBody() {
  return { error: "You've used the AI allowance of your free 24 hours.", code: FREE_ACCESS_LIMIT };
}
