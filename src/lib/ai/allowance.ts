// What a customer is shown about their AI allowance, and when more frees up.
//
// Pure functions only: no network, no database, no DOM. The server loader
// (allowance.server.ts) feeds them rows read from the same tables the real
// gate uses, and the client renders the result.
//
// Source of truth: public.ai_remaining(user) in the database (migration
// 0006/20261222000000). It sums, over a ROLLING 24 hours,
//     coalesce(ai_log.allowance_units, ai_log.total_tokens)
// plus unexpired holds in ai_reservations, against the cap:
//     admin / tester role  -> unlimited
//     active subscription  -> 500,000
//     everyone else        -> the per-user cap stored in user_prefs (default 15,000)
// Nothing here changes a charge, a limit or a role; it only reads and explains.
//
// nextFreeAt: usage does not reset at midnight. Each counted ai_log row stops
// counting 24 hours after it was written, so the next time anything frees up is
// (oldest still-counted row's created_at + 24 h), and nextFreeUnits is what
// that row (and any row written in the same instant) frees. Holds are NOT rows
// and are ignored for this: they last at most 10 minutes and are released when
// the request finishes, so they never produce "exhausted" or a reset time.

import { noAccessCopy, type NoAccessReason } from "@/lib/entitlements/access-copy";

export const AI_ALLOWANCE_WINDOW_HOURS = 24;
export const AI_ALLOWANCE_SUBSCRIBED_CAP = 500_000;
export const AI_ALLOWANCE_DEFAULT_CAP = 15_000;
/**
 * What /api/ai reserves before it starts a reply (log.server reserve_ai_budget). A request is
 * refused as "used up" when ai_remaining is below this, even though some units are left, so the
 * meter must not say "N% left" without also saying a reply may not start. Same numbers the route
 * uses (one place), values unchanged.
 */
export const AI_COACH_HOLD_UNITS = 2200;
export const AI_CARD_HOLD_UNITS = 1800;
/** Below this share of the cap left the meter turns to its "low" state. */
export const AI_ALLOWANCE_LOW_SHARE = 0.2;

const WINDOW_MS = AI_ALLOWANCE_WINDOW_HOURS * 3_600_000;

export type AllowanceState = "unlimited" | "ok" | "low" | "exhausted";
export type AllowanceRole = "admin" | "tester";

export type AllowanceSnapshot = {
  unlimited: boolean;
  /** Set only when unlimited, so the screen can say "(tester)". */
  role: AllowanceRole | null;
  /** "free": the one 24-hour period; "none": it is over or not started, and no Premium. */
  plan: "unlimited" | "subscribed" | "capped" | "free" | "none";
  noAccess?: NoAccessReason;
  /** Units left in the rolling window, or null when unlimited. */
  remaining: number | null;
  cap: number | null;
  windowHours: number;
  /** ISO time the oldest still-counted usage ages out, or null when nothing is counted. */
  nextFreeAt: string | null;
  /** Units that free up at nextFreeAt. */
  nextFreeUnits: number;
  state: AllowanceState;
  /** ISO time the server computed this. */
  checkedAt: string;
};

/** The columns of public.ai_log the allowance is computed from. */
export type UsageRow = {
  created_at: string;
  allowance_units?: number | null;
  prompt_tokens?: number | null;
  completion_tokens?: number | null;
};

type TimeLike = number | string | Date;
const ms = (t: TimeLike): number =>
  typeof t === "number" ? t : typeof t === "string" ? Date.parse(t) : t.getTime();

/** Units one row costs: allowance_units, else prompt + completion (what total_tokens is). */
export function rowUnits(r: UsageRow): number {
  const n = r.allowance_units ?? (r.prompt_tokens ?? 0) + (r.completion_tokens ?? 0);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

type Counted = { at: number; units: number };

/** Rows that still count at `now` (strictly newer than now - 24 h) and cost something, oldest first. */
export function counted(rows: UsageRow[], now: TimeLike): Counted[] {
  const edge = ms(now) - WINDOW_MS;
  const out: Counted[] = [];
  for (const r of rows) {
    const at = Date.parse(r.created_at);
    const units = rowUnits(r);
    if (Number.isFinite(at) && at > edge && units > 0) out.push({ at, units });
  }
  return out.sort((a, b) => a.at - b.at);
}

export function nextFreeFrom(
  rows: UsageRow[],
  now: TimeLike,
): { nextFreeAt: string | null; nextFreeUnits: number } {
  const list = counted(rows, now);
  if (list.length === 0) return { nextFreeAt: null, nextFreeUnits: 0 };
  const first = list[0].at;
  const units = list.filter((c) => c.at === first).reduce((n, c) => n + c.units, 0);
  return { nextFreeAt: new Date(first + WINDOW_MS).toISOString(), nextFreeUnits: units };
}

export type AllowanceInput = {
  now: TimeLike;
  role: AllowanceRole | null;
  subscribed: boolean;
  /** the per-user cap stored in user_prefs, or null when the user has no row. */
  prefCap: number | null;
  rows: UsageRow[];
  /** Units held by unexpired ai_reservations. */
  holdUnits: number;
  /** The value public.ai_remaining returned, when it could be called. Wins over arithmetic. */
  serverRemaining?: number | null;
  /** Cap derived from ai_remaining when the subscription lookup is unavailable. */
  capOverride?: number;
};

export function computeAllowance(i: AllowanceInput): AllowanceSnapshot {
  const checkedAt = new Date(ms(i.now)).toISOString();
  if (i.role) {
    return {
      unlimited: true,
      role: i.role,
      plan: "unlimited",
      remaining: null,
      cap: null,
      windowHours: AI_ALLOWANCE_WINDOW_HOURS,
      nextFreeAt: null,
      nextFreeUnits: 0,
      state: "unlimited",
      checkedAt,
    };
  }
  const cap = i.capOverride != null
    ? i.capOverride
    : i.subscribed
    ? AI_ALLOWANCE_SUBSCRIBED_CAP
    : i.prefCap != null && Number.isFinite(i.prefCap) && i.prefCap >= 0
      ? Math.floor(i.prefCap)
      : AI_ALLOWANCE_DEFAULT_CAP;
  const settled = counted(i.rows, i.now).reduce((n, c) => n + c.units, 0);
  const arithmetic = Math.max(0, cap - settled - Math.max(0, i.holdUnits));
  const remaining =
    i.serverRemaining != null && Number.isFinite(i.serverRemaining)
      ? Math.min(cap, Math.max(0, Math.floor(i.serverRemaining)))
      : arithmetic;
  const exhausted = cap - settled <= 0;
  const state: AllowanceState = exhausted
    ? "exhausted"
    : remaining <= cap * AI_ALLOWANCE_LOW_SHARE
      ? "low"
      : "ok";
  return {
    unlimited: false,
    role: null,
    plan: cap === AI_ALLOWANCE_SUBSCRIBED_CAP ? "subscribed" : "capped",
    remaining: exhausted ? 0 : remaining,
    cap,
    windowHours: AI_ALLOWANCE_WINDOW_HOURS,
    ...nextFreeFrom(i.rows, i.now),
    state,
    checkedAt,
  };
}

// ------------------------------------------------------------------ wording

export type FormatOptions = { timeZone?: string; locale?: string };

const NARROW_SPACES = /[\u202f\u00a0]/g;

/** "2 h 10 m", "45 min", "less than a minute". */
export function formatRelative(deltaMs: number): string {
  if (deltaMs < 60_000) return "less than a minute";
  const minutes = Math.round(deltaMs / 60_000);
  if (minutes < 60) return `about ${minutes} min`;
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return m === 0 ? `about ${h} h` : `about ${h} h ${m} m`;
}

function localDay(t: number, opts: FormatOptions): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: opts.timeZone, dateStyle: "short" }).format(
    new Date(t),
  );
}

/**
 * "4:35 PM (about 2 h 10 m)" in the viewer's own time zone; "tomorrow at ..."
 * when the time falls on another local calendar day. Returns null when `iso`
 * is not a time.
 */
export function formatNextFree(
  iso: unknown,
  now: TimeLike,
  opts: FormatOptions = {},
): { time: string; relative: string; sentence: string; past: boolean } | null {
  if (typeof iso !== "string" || !iso.trim()) return null;
  const at = Date.parse(iso);
  if (!Number.isFinite(at)) return null;
  const nowMs = ms(now);
  let clock: string;
  try {
    clock = new Intl.DateTimeFormat(opts.locale, {
      hour: "numeric",
      minute: "2-digit",
      timeZone: opts.timeZone,
    })
      .format(new Date(at))
      .replace(NARROW_SPACES, " ");
  } catch {
    return null;
  }
  const time = localDay(at, opts) === localDay(nowMs, opts) ? clock : `tomorrow at ${clock}`;
  const relative = formatRelative(at - nowMs);
  return {
    time,
    relative,
    sentence: `${time} (${relative})`,
    past: at <= nowMs,
  };
}

// ------------------------------------------------------------------- meter

export type MeterStatus = "checking" | "ready" | "error";
export type MeterView = {
  status: MeterStatus;
  /** Always the server's latest value, or null while checking / after an error. */
  snapshot: AllowanceSnapshot | null;
};

export type MeterText = {
  label: string;
  detail: string;
  /** 0-100, or null when there is no trustworthy number to show. */
  percent: number | null;
  tone: "neutral" | "low" | "empty";
};

/** Neutral, plain wording for the allowance meter. */
export function meterView(view: MeterView, opts: FormatOptions & { now?: TimeLike } = {}): MeterText {
  const now = opts.now ?? Date.now();
  if (view.status === "checking") {
    return { label: "AI allowance: checking…", detail: "", percent: null, tone: "neutral" };
  }
  const s = view.snapshot;
  if (view.status === "error" || !s) {
    return {
      label: "AI allowance: couldn't check right now",
      detail: "Your allowance is unchanged. It will update when you're back online.",
      percent: null,
      tone: "neutral",
    };
  }
  if (s.unlimited) {
    return {
      label: `AI allowance: Unlimited (${s.role ?? "tester"})`,
      detail: "No daily AI limit applies to this account.",
      percent: null,
      tone: "neutral",
    };
  }
  if (s.plan === "none") {
    return {
      label: noAccessCopy(s.noAccess ?? "ended", false).title,
      detail: "",
      percent: null,
      tone: "neutral",
    };
  }
  const cap = s.cap ?? 0;
  const left = s.remaining ?? 0;
  const next = formatNextFree(s.nextFreeAt, now, opts);
  const rolling =
    s.plan === "free"
      ? "For the whole of your free 24 hours."
      : `Rolling ${s.windowHours} h window, not a midnight reset.`;
  if (s.state === "exhausted") {
    return {
      label: s.plan === "free" ? "AI allowance: used up" : "AI allowance: used up for now",
      detail: next
        ? next.past
          ? "More should be free now."
          : `More frees up at ${next.sentence}.`
        : rolling,
      percent: 0,
      tone: "empty",
    };
  }
  const raw = cap > 0 ? Math.round((left / cap) * 100) : 0;
  const percent = left > 0 ? Math.min(raw, left < cap ? 99 : 100) : 0;
  const shown = left > 0 ? Math.max(1, percent) : 0;
  // A little is left, but less than a reply reserves: the server refuses a new voice reply
  // (and says "used up") until more frees up. Say so here instead of promising a reply.
  if (left > 0 && left < AI_COACH_HOLD_UNITS) {
    return {
      label: `AI allowance: ${shown}% left`,
      detail: `Not enough left for another reply. ${
        next && !next.past ? `More frees up at ${next.sentence}.` : rolling
      }`,
      percent: shown,
      tone: "low",
    };
  }
  return {
    label: `AI allowance: ${shown}% left`,
    detail: next && !next.past ? `${rolling} Next frees up at ${next.sentence}.` : rolling,
    percent: shown,
    tone: s.state === "low" ? "low" : "neutral",
  };
}

/** With fewer units left than two replies need, the Companion says so. */
export const AI_ALLOWANCE_NOTICE_UNITS = 2 * AI_COACH_HOLD_UNITS;

/** One plain sentence for the Companion when the allowance is nearly or fully used up, else null. */
export function allowanceNotice(
  view: MeterView,
  opts: FormatOptions & { now?: TimeLike } = {},
): string | null {
  const s = view.status === "ready" ? view.snapshot : null;
  if (!s || s.unlimited || s.remaining == null) return null;
  if (s.state !== "exhausted" && s.remaining >= AI_ALLOWANCE_NOTICE_UNITS) return null;
  const next = formatNextFree(s.nextFreeAt, opts.now ?? Date.now(), opts);
  // Below one reply the server refuses: that is used up for the person talking.
  const lead =
    s.state === "exhausted" || s.remaining < AI_COACH_HOLD_UNITS
      ? "Your AI allowance is used up for now."
      : "Your AI allowance is nearly used up.";
  return next && !next.past ? `${lead} More is free at ${next.sentence}.` : lead;
}

// -------------------------------------------------------- voice-turn preflight

export type VoicePreflight =
  | { blocked: false }
  | { blocked: true; message: string; nextFreeAt: string | null; left: number };

/** A snapshot older than this is not trusted to refuse a turn (the server decides instead). */
export const PREFLIGHT_MAX_AGE_MS = 10 * 60_000;

/**
 * Should the page refuse a voice turn BEFORE recording and uploading it?
 *
 * Speech to text is charged before /api/ai reaches its reply gate, and the gate refuses any
 * reply that starts with fewer than AI_COACH_HOLD_UNITS left. So with 1 to 2,199 units left,
 * every attempt used to burn transcription units and still end in "used up". When the
 * allowance snapshot the page already holds says there is less than one reply's hold left,
 * say so now and record nothing.
 *
 * This only ever refuses on a trustworthy "not enough" snapshot: unlimited roles, a missing,
 * errored or old snapshot, or one whose "more frees up" time has already passed (so the number
 * may be too low now) are all allowed through, and the server stays the authority on every
 * request. Nothing here changes a charge, a limit or a role.
 */
export function voicePreflight(
  snapshot: AllowanceSnapshot | null | undefined,
  opts: FormatOptions & { now?: TimeLike } = {},
): VoicePreflight {
  const now = ms(opts.now ?? Date.now());
  const s = snapshot;
  if (!s || s.unlimited || s.remaining == null || !Number.isFinite(s.remaining)) {
    return { blocked: false };
  }
  const checked = Date.parse(s.checkedAt);
  if (!Number.isFinite(checked) || now - checked > PREFLIGHT_MAX_AGE_MS || checked > now + 60_000) {
    return { blocked: false };
  }
  if (s.remaining >= AI_COACH_HOLD_UNITS) return { blocked: false };
  const next = formatNextFree(s.nextFreeAt, now, opts);
  // Units may have freed up since the snapshot was taken: let the server decide.
  if (next?.past) return { blocked: false };
  const lead =
    s.remaining > 0
      ? "Not enough AI allowance left to start a new voice reply."
      : "AI allowance is used up for now.";
  const tail = next ? `More frees up at ${next.sentence}.` : `It frees up gradually over a rolling ${s.windowHours} h window.`;
  return {
    blocked: true,
    message: `${lead} Nothing was recorded. ${tail}`,
    nextFreeAt: s.nextFreeAt,
    left: s.remaining,
  };
}
