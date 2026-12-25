// Read-only loader for the allowance meter and for the refusal's next-free time.
//
// Reads exactly what public.ai_remaining reads (roles, subscription, the stored
// cap, the rolling 24 h ai_log window, live holds) and asks ai_remaining itself
// for the number to show. It never writes, reserves, releases or charges.
// All reads are for ONE user id that the caller took from the verified session.
import type { SupabaseClient } from "@supabase/supabase-js";
import { isNativeAppRequest } from "@/lib/native-request";
import {
  AI_ALLOWANCE_WINDOW_HOURS,
  computeAllowance,
  counted,
  nextFreeFrom,
  type AllowanceRole,
  type AllowanceSnapshot,
  type UsageRow,
} from "./allowance";

const LOG_ROW_LIMIT = 20_000;
/** public.ai_remaining returns bigint max for unlimited roles. */
const UNLIMITED_SENTINEL = 1e18;

type Admin = Pick<SupabaseClient, "rpc" | "from">;

async function readLogRows(admin: Admin, userId: string, now: Date): Promise<UsageRow[]> {
  const since = new Date(now.getTime() - AI_ALLOWANCE_WINDOW_HOURS * 3_600_000).toISOString();
  const run = (cols: string) =>
    admin
      .from("ai_log")
      .select(cols)
      .eq("user_id", userId)
      .gt("created_at", since)
      .order("created_at", { ascending: true })
      .limit(LOG_ROW_LIMIT);
  let res = await run("created_at,allowance_units,prompt_tokens,completion_tokens");
  // A server that precedes migration 0006 has no allowance_units column yet.
  if (res.error) res = await run("created_at,prompt_tokens,completion_tokens");
  if (res.error) throw new Error("allowance_unavailable");
  return (res.data ?? []) as unknown as UsageRow[];
}

/**
 * The iPhone app sells nothing while App Store purchases are off, so inside it
 * every customer has the same free allowance, including people who subscribed on
 * the website (Guideline 3.1.3(b): a web subscription may unlock features in the
 * app only when the app also sells it). Tester and admin roles are not affected.
 */
export function appUsesFreeAllowance(
  headers: Headers | null | undefined,
  env?: Record<string, string | undefined>,
): boolean {
  return isNativeAppRequest(headers) && (env ?? process.env).IAP_ENABLED !== "true";
}

/**
 * May this request from the free app start? Only a website subscriber needs the
 * extra look: for everyone else the database applies the same cap by itself.
 * `reserved` settles when the request's own hold has been placed (or refused) and
 * names it: the hold is not counted against the request it belongs to.
 */
export async function checkFreeAllowance(
  admin: Admin,
  userId: string,
  units: number,
  reserved: Promise<string | undefined> = Promise.resolve(undefined),
): Promise<"ok" | "exhausted" | "unavailable"> {
  const [live, sandbox] = await Promise.all([
    admin.rpc("has_active_subscription", { user_uuid: userId, check_env: "live" }),
    admin.rpc("has_active_subscription", { user_uuid: userId, check_env: "sandbox" }),
  ]);
  if (live.data === false && sandbox.data === false) return "ok";
  const ownHold = await reserved;
  const now = new Date();
  const free = await loadAllowance(admin, userId, now, { free: true, ownHold });
  if (free.unlimited || (free.remaining ?? 0) >= Math.max(1, units)) return "ok";
  // As in the database: a temporary hold is not proof of settled exhaustion.
  const holds = await admin
    .from("ai_reservations")
    .select("id,units")
    .eq("user_id", userId)
    .gt("expires_at", now.toISOString());
  const others = ((holds.data ?? []) as { id?: string }[]).filter((h) => !ownHold || h.id !== ownHold);
  return holds.error || others.length > 0 ? "unavailable" : "exhausted";
}

export async function loadAllowance(
  admin: Admin,
  userId: string,
  now: Date | number = new Date(),
  opts: { free?: boolean; ownHold?: string } = {},
): Promise<AllowanceSnapshot> {
  const at = typeof now === "number" ? new Date(now) : now;
  const [adminRole, testerRole, live, sandbox] = await Promise.all([
    admin.rpc("has_role", { _user_id: userId, _role: "admin" }),
    admin.rpc("has_role", { _user_id: userId, _role: "tester" }),
    admin.rpc("has_active_subscription", { user_uuid: userId, check_env: "live" }),
    admin.rpc("has_active_subscription", { user_uuid: userId, check_env: "sandbox" }),
  ]);
  if (adminRole.error || testerRole.error) throw new Error("allowance_unavailable");
  // That function is locked down for browser roles; if the service role cannot
  // call it the cap is taken from ai_remaining itself (see below), never guessed.
  const subscriptionKnown = !live.error && !sandbox.error;
  const role: AllowanceRole | null =
    adminRole.data === true ? "admin" : testerRole.data === true ? "tester" : null;
  if (role) return computeAllowance({ now: at, role, subscribed: false, prefCap: null, rows: [], holdUnits: 0 });

  const [prefs, rows, holds, remaining] = await Promise.all([
    admin.from("user_prefs").select("ai_daily_token_cap").eq("user_id", userId).maybeSingle(),
    readLogRows(admin, userId, at),
    admin
      .from("ai_reservations")
      .select("id,units")
      .eq("user_id", userId)
      .gt("expires_at", at.toISOString()),
    admin.rpc("ai_remaining", { _user_id: userId }),
  ]);
  const holdUnits = holds.error
    ? 0 // before migration 0006 there are no holds
    : ((holds.data ?? []) as { id?: string; units: number }[]).reduce(
        (n, h) => n + (opts.ownHold && h.id === opts.ownHold ? 0 : (h.units ?? 0)),
        0,
      );
  const serverRemaining =
    !remaining.error && typeof remaining.data === "number" && remaining.data < UNLIMITED_SENTINEL
      ? remaining.data
      : null;
  const subscribed = live.data === true || sandbox.data === true;
  if (opts.free && (subscribed || !subscriptionKnown)) {
    // ai_remaining answers for the website's cap; count against the free one instead.
    if (holds.error) throw new Error("allowance_unavailable");
    return computeAllowance({
      now: at,
      role: null,
      subscribed: false,
      prefCap: (prefs.data as { ai_daily_token_cap?: number } | null)?.ai_daily_token_cap ?? null,
      rows,
      holdUnits,
    });
  }
  if (!subscriptionKnown && serverRemaining === null) throw new Error("allowance_unavailable");
  const settled = counted(rows, at).reduce((n, c) => n + c.units, 0);
  return computeAllowance({
    now: at,
    role: null,
    subscribed,
    capOverride: subscriptionKnown ? undefined : (serverRemaining as number) + settled + holdUnits,
    prefCap: (prefs.data as { ai_daily_token_cap?: number } | null)?.ai_daily_token_cap ?? null,
    rows,
    holdUnits,
    serverRemaining,
  });
}

/** For the 429 refusal body: when does the next usage age out? Never throws. */
export async function loadNextFree(
  admin: Admin,
  userId: string,
  now: Date = new Date(),
  timeoutMs = 1500,
): Promise<{ nextFreeAt: string; nextFreeUnits: number } | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("next-free timeout")), timeoutMs);
    });
    const rows = await Promise.race([readLogRows(admin, userId, now), timeout]);
    const next = nextFreeFrom(rows, now);
    return next.nextFreeAt ? { nextFreeAt: next.nextFreeAt, nextFreeUnits: next.nextFreeUnits } : null;
  } catch {
    return null;
  } finally {
    if (timer) clearTimeout(timer);
  }
}
