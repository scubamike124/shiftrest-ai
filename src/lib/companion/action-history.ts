// Slice 9 — Action history (per-device, localStorage ring buffer).
// Keeps the last 50 actions the Companion has executed or attempted so the
// user can inspect what happened and retry failures.

import type { CompanionAction } from "./actions";
import { currentUserScope } from "../user-scope";

export type ActionStatus = "queued" | "executing" | "completed" | "failed" | "cancelled";

export type ActionErrorKind =
  | "offline"
  | "unauthenticated"
  | "permission_denied"
  | "not_found"
  | "validation"
  | "conflict"
  | "unavailable"
  | "unknown";

export type ActionHistoryEntry = {
  id: string;
  at: number; // ms epoch
  kind: CompanionAction["kind"];
  label: string; // human-readable title from describeAction
  status: ActionStatus;
  message: string;
  errorKind?: ActionErrorKind;
  /** Serialized action so a retry can re-run it. */
  snapshot: CompanionAction;
};

/**
 * Storage key prefix. The history is kept per account (`<prefix>:<userId>`): the entries
 * name what the assistant did for that customer, so a second account on the same device must
 * never read them. The old device-wide key is never read and is purged by the cache guard.
 */
export const HISTORY_KEY = "restpilot.companion.history.v1";
/** Key for the signed-in account, or null when nobody is known (then nothing is read or kept). */
function storageKey(): string | null {
  const uid = currentUserScope();
  return uid ? `${HISTORY_KEY}:${uid}` : null;
}
const MAX = 50;
const EVENT = "companion-action-history:changed";

function read(): ActionHistoryEntry[] {
  if (typeof window === "undefined") return [];
  const key = storageKey();
  if (!key) return [];
  try {
    const raw = window.localStorage.getItem(key);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as ActionHistoryEntry[];
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function write(entries: ActionHistoryEntry[]) {
  if (typeof window === "undefined") return;
  const key = storageKey();
  if (!key) return;
  try {
    window.localStorage.setItem(key, JSON.stringify(entries.slice(0, MAX)));
    window.dispatchEvent(new CustomEvent(EVENT));
  } catch {
    /* quota / privacy mode → silently drop */
  }
}

export function listHistory(): ActionHistoryEntry[] {
  return read();
}

export function recordHistory(entry: Omit<ActionHistoryEntry, "id" | "at"> & { id?: string; at?: number }): ActionHistoryEntry {
  const e: ActionHistoryEntry = {
    id: entry.id ?? (crypto.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`),
    at: entry.at ?? Date.now(),
    kind: entry.kind,
    label: entry.label,
    status: entry.status,
    message: entry.message,
    errorKind: entry.errorKind,
    snapshot: entry.snapshot,
  };
  const next = [e, ...read()].slice(0, MAX);
  write(next);
  return e;
}

export function clearHistory(): void {
  write([]);
}

export function subscribeHistory(cb: () => void): () => void {
  if (typeof window === "undefined") return () => undefined;
  const fn = () => cb();
  window.addEventListener(EVENT, fn);
  window.addEventListener("storage", fn);
  return () => {
    window.removeEventListener(EVENT, fn);
    window.removeEventListener("storage", fn);
  };
}

export function isRetryable(kind?: ActionErrorKind): boolean {
  return kind === "offline" || kind === "unknown" || kind === "conflict";
}
