// Where Apple Health data lives: in memory for the signed-in account. Only the
// connection marker persists across launches. It is never sent to RestPilot's
// servers or to the AI coach.
//
// Connect: ask iOS for read access, read 14 days, keep the nightly summaries.
// Refresh: read again (no prompt once asked). Disconnect: stop reading and
// delete everything stored here.

import { nativePlatform, nativePlugin } from "@/lib/native/capacitor";
import {
  mapAppleHealthNights,
  type AppleHealthNight,
  type RawAppleHealth,
} from "@/lib/health/apple-health";

const KEY = "rp:apple-health:v1";
const READ_DAYS = 14;
let activeOwner: string | null = null;
let readings: AppleHealthState | null = null;
let revision = 0;
let disconnected = false;

export type AppleHealthState = {
  v: 1;
  ownerUserId: string;
  connectedAt: string;
  lastReadAt: string | null;
  nights: AppleHealthNight[];
};

type RestPilotHealthPlugin = {
  isAvailable(): Promise<{ available: boolean }>;
  requestReadAuthorization(): Promise<{ requested: boolean }>;
  readSamples(o: { days: number }): Promise<RawAppleHealth & { partialError?: string }>;
};

function plugin(): RestPilotHealthPlugin | null {
  return nativePlatform() === "ios" ? nativePlugin<RestPilotHealthPlugin>("RestPilotHealth") : null;
}

/** True only inside the iPhone app, with the plugin installed and Health available. */
export async function appleHealthAvailable(): Promise<boolean> {
  const p = plugin();
  if (!p) return false;
  try {
    return (await p.isAvailable()).available === true;
  } catch {
    return false;
  }
}

// A WebView's localStorage can be backed up. Never persist readings or a
// last-read timestamp. Replace older copies without returning their samples.
function marker(s: AppleHealthState): AppleHealthState {
  return {
    v: 1,
    ownerUserId: s.ownerUserId,
    connectedAt: s.connectedAt,
    lastReadAt: null,
    nights: [],
  };
}

function storedMarker(): AppleHealthState | null {
  if (disconnected) return null;
  try {
    const raw = window.localStorage.getItem(KEY);
    if (!raw) return null;
    const s = JSON.parse(raw) as AppleHealthState;
    if (s?.v !== 1 || typeof s.ownerUserId !== "string" || typeof s.connectedAt !== "string") {
      throw new Error();
    }
    const clean = marker(s);
    if (raw !== JSON.stringify(clean)) window.localStorage.setItem(KEY, JSON.stringify(clean));
    return clean;
  } catch {
    try {
      window.localStorage.removeItem(KEY);
    } catch {
      // Storage unavailable. Never return cached measurements.
    }
    return null;
  }
}

function notify(refresh = false) {
  window.dispatchEvent(new CustomEvent("rp:apple-health-changed", { detail: { refresh } }));
}

export function setAppleHealthAccount(userId: string | null): void {
  if (!userId) {
    activeOwner = null;
    clearAppleHealth();
    return;
  }
  if (userId === activeOwner) return;
  activeOwner = userId;
  revision++;
  readings = null;
  const saved = storedMarker();
  if (saved && saved.ownerUserId !== userId) clearAppleHealth();
  else notify(true);
}

export function loadAppleHealth(userId: string | null): AppleHealthState | null {
  if (typeof window === "undefined" || !userId || activeOwner !== userId) return null;
  const saved = storedMarker();
  if (saved?.ownerUserId !== userId) return null;
  return readings?.ownerUserId === userId && readings.connectedAt === saved.connectedAt
    ? readings
    : saved;
}

// Permission changes in Settings must take effect before displaying old data.
// Mounted Health views can now re-read the authorized samples without a prompt.
export function resumeAppleHealth(): void {
  if (!activeOwner || !loadAppleHealth(activeOwner)) return;
  revision++;
  readings = null;
  notify(true);
}

function save(s: AppleHealthState): void {
  window.localStorage.setItem(KEY, JSON.stringify(marker(s)));
  disconnected = false;
  readings = s;
  notify();
}

/** Disconnect / sign-out / account deletion: invalidate even an in-flight Connect. */
export function clearAppleHealth(): void {
  disconnected = true;
  revision++;
  readings = null;
  if (typeof window === "undefined") return;
  try {
    window.localStorage.removeItem(KEY);
  } catch {
    // A failed removal must not re-enable background reads.
    try {
      window.localStorage.setItem(KEY, "");
    } catch {
      // The in-memory disconnect stays in force even if writes are blocked.
    }
  }
  notify();
}

type ReadResult = { nights: AppleHealthNight[]; partial: boolean };

/**
 * Only a locked database can temporarily keep earlier measurements.
 * Errors for denied or restricted types must never restore cached samples.
 */
async function read(p: RestPilotHealthPlugin): Promise<ReadResult | null> {
  const raw = await p.readSamples({ days: READ_DAYS });
  const nights = mapAppleHealthNights(raw);
  // HealthReader reports NSError.domain:code. HKError.databaseInaccessible is 6.
  const locked = raw.partialError === "com.apple.healthkit:6";
  if (locked && nights.length === 0) return null;
  return { nights, partial: Boolean(raw.partialError) };
}

/** Call only from the person's tap on Connect: it can show Apple's permission sheet. */
export async function connectAppleHealth(userId: string): Promise<AppleHealthState> {
  const p = plugin();
  if (!p) throw new Error("Apple Health is only available in the RestPilot iPhone app.");
  const request = ++revision;
  const check = () => {
    if (!userId || userId !== activeOwner || request !== revision) {
      throw new Error("Apple Health connection cancelled.");
    }
  };
  check();
  const auth = await p.requestReadAuthorization();
  check();
  if (auth?.requested !== true) throw new Error("Apple Health permission request failed.");
  const now = new Date().toISOString();
  const state: AppleHealthState = {
    v: 1,
    ownerUserId: userId,
    connectedAt: now,
    lastReadAt: now,
    nights: (await read(p))?.nights ?? [],
  };
  check();
  save(state);
  return state;
}

const REFRESH_AFTER_MS = 60 * 60_000;
const AUTO_RETRY_MS = 15 * 60_000;

/**
 * Whether the quiet background re-read should run now. Data older than an
 * hour is due, but never more than once per 15 minutes: a partly failed read
 * saves (which re-renders every view) without counting as a read, so without
 * this gap the views would re-read HealthKit in a loop.
 */
export function autoRefreshDue(
  state: Pick<AppleHealthState, "lastReadAt">,
  lastAttemptMs: number,
  nowMs: number,
): boolean {
  if (nowMs - lastAttemptMs < AUTO_RETRY_MS) return false;
  const read = state.lastReadAt ? Date.parse(state.lastReadAt) : NaN;
  return !Number.isFinite(read) || nowMs - read >= REFRESH_AFTER_MS;
}

/** Re-reads for a connected account. Never prompts and never connects anyone. */
export async function refreshAppleHealth(userId: string): Promise<AppleHealthState | null> {
  const current = loadAppleHealth(userId);
  const p = plugin();
  if (!current || !p) return current;
  const request = ++revision;
  const result = await read(p);
  if (request !== revision || activeOwner !== userId || storedMarker()?.ownerUserId !== userId)
    return null;
  // The phone is locked. Retry after unlock.
  if (result === null) return current;
  // HealthReader reports only the first query error. Missing heart-rate
  // fields can indicate revoked access even if another query was locked.
  const next: AppleHealthState = {
    ...current,
    lastReadAt: result.partial ? null : new Date().toISOString(),
    nights: result.nights,
  };
  save(next);
  return next;
}
