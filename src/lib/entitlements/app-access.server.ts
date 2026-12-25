// Server only: what an account may use now. The rule is public.app_access in the database (docs/storekit); the AI
// allowance (public.ai_remaining) follows the same function, so the two cannot disagree. Change it there.
import type { SupabaseClient } from "@supabase/supabase-js";
import type { NoAccessReason } from "./access-copy";
import { isMissingRelationError } from "./store-errors";

export type AppAccess =
  | { state: "premium" }
  /** The one 24-hour period, still running. */
  | { state: "free"; startedAt: string; endsAt: string }
  /** No Premium, and the 24 hours are over, not started, or were used with another account. */
  | { state: "none"; reason: NoAccessReason };

type Admin = Pick<SupabaseClient, "rpc">;
const REASONS: readonly unknown[] = ["not_started", "ended", "used_before"];

export function parseAppAccess(value: unknown): AppAccess {
  const v = (value ?? {}) as Record<string, unknown>;
  if (v.state === "premium") return { state: "premium" };
  if (v.state === "free" && typeof v.started_at === "string" && typeof v.ends_at === "string")
    return { state: "free", startedAt: v.started_at, endsAt: v.ends_at };
  if (v.state === "none" && REASONS.includes(v.reason))
    return { state: "none", reason: v.reason as NoAccessReason };
  throw new Error("The account's access could not be read");
}

/** null: docs/storekit is not applied to this database yet. Any other failure throws. */
export async function readAppAccess(admin: Admin, userId: string): Promise<AppAccess | null> {
  const { data, error } = await admin.rpc("app_access", { _user_id: userId });
  if (error && isMissingRelationError(error)) return null;
  if (error) throw new Error("The account's access could not be read");
  return parseAppAccess(data);
}

/**
 * The account's access. Throws when it cannot be known. It never starts the 24 hours: only the customer does, with the
 * button of the welcome note (app-access.functions.ts).
 *
 * Until docs/storekit is applied the rule of before goes on: a subscriber is Premium, everyone else has the daily
 * allowance, told here as a period that is always running.
 */
export async function getAppAccess(admin: Admin, userId: string): Promise<AppAccess> {
  const access = await readAppAccess(admin, userId);
  if (access) return access;
  const answers = await Promise.all([
    admin.rpc("has_role", { _user_id: userId, _role: "admin" }),
    admin.rpc("has_role", { _user_id: userId, _role: "tester" }),
    admin.rpc("has_active_subscription", { user_uuid: userId, check_env: "live" }),
    admin.rpc("has_active_subscription", { user_uuid: userId, check_env: "sandbox" }),
  ]);
  if (answers.some((a) => a.data === true)) return { state: "premium" };
  if (answers.some((a) => a.error)) throw new Error("The account's access could not be read");
  const day = 24 * 3_600_000;
  return {
    state: "free",
    startedAt: new Date(Date.now() - day).toISOString(),
    endsAt: new Date(Date.now() + day).toISOString(),
  };
}
