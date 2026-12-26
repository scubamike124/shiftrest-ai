import { createServerFn } from "@tanstack/react-start";
import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";
import { isMissingRelationError } from "@/lib/entitlements/store-errors";

/**
 * Tables that store user-scoped data. Order matters for FK safety, but every
 * row is keyed by user_id so we can purge in any order.
 *
 * subscriptions, legal_acceptances, notification_log, ai_log and
 * ai_reservations are not listed, but they go too: their user_id references
 * auth.users ON DELETE CASCADE, so deleting the auth user removes the rows.
 *
 * What remains after a deletion: payment records at Stripe, the log of emails
 * sent (email_send_log, by address, no reference to the user) and backups
 * until they are overwritten.
 */
const USER_TABLES = [
  "shifts",
  "employers",
  "user_prefs",
  "coach_messages",
  "ai_memory",
  "ai_recommendations",
  "ai_patterns",
  "ai_feedback",
  "user_events",
  "trips",
  "tz_events",
  "push_subscriptions",
  "notification_prefs",
  "wearable_connections",
  "wearable_readings",
  "profiles",
] as const;

/**
 * Other tables holding the user's own data. Deleting the auth user removes
 * their rows (user_id REFERENCES auth.users ON DELETE CASCADE), so they are
 * not in USER_TABLES, but a data export must still include them.
 */
const EXPORT_ONLY_TABLES = [
  "ai_memory_proposals",
  "automations",
  "automation_runs",
  "calendar_feeds",
  "companion_routines",
  "companion_skills",
  "personal_items",
  "partner_shares",
  "routine_suggestions",
  "smart_devices",
  "sound_mixes",
  "traffic_destinations",
  "trial_usage",
  "free_access_windows",
] as const;

/** profiles is keyed by id (= auth user id), every other table by user_id. */
function ownerColumn(table: string): "id" | "user_id" {
  return table === "profiles" ? "id" : "user_id";
}

async function attemptStripeCancel(
  userId: string,
): Promise<{ canceled: boolean; reason?: string; notCanceled?: string[] }> {
  try {
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const { data: subs } = await supabaseAdmin
      .from("subscriptions")
      .select("stripe_subscription_id, environment, status")
      .eq("user_id", userId);
    if (!subs || subs.length === 0) return { canceled: false, reason: "no_subscription" };
    const { createStripeClient } = await import("@/lib/stripe.server");
    let canceledAny = false;
    const notCanceled: string[] = [];
    for (const row of subs) {
      if (!row.stripe_subscription_id) continue;
      if (row.status === "canceled") continue;
      try {
        const stripe = createStripeClient((row.environment ?? "sandbox") as "sandbox" | "live");
        await stripe.subscriptions.cancel(row.stripe_subscription_id);
        await supabaseAdmin
          .from("subscriptions")
          .update({ status: "canceled", cancel_at_period_end: true })
          .eq("stripe_subscription_id", row.stripe_subscription_id);
        canceledAny = true;
      } catch (err) {
        console.error("stripe cancel failed", err);
        notCanceled.push(row.stripe_subscription_id);
      }
    }
    return { canceled: canceledAny, ...(notCanceled.length ? { notCanceled } : {}) };
  } catch (err) {
    console.error("attemptStripeCancel failed", err);
    return { canceled: false, reason: "error" };
  }
}

/**
 * Permanently delete the signed-in user's account and personal data.
 * Returns a manifest of what was deleted and what remains.
 */
export const deleteAccountFn = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }) => {
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const uid = context.userId;

    // Capture the user's email BEFORE deletion so we can send confirmation.
    const { data: userLookup } = await supabaseAdmin.auth.admin.getUserById(uid);
    const userEmail = userLookup?.user?.email ?? null;

    const stripe = await attemptStripeCancel(uid);

    const deleted: string[] = [];
    const failed: string[] = [];
    for (const table of USER_TABLES) {
      const client = supabaseAdmin as unknown as {
        from: (t: string) => { delete: () => { eq: (c: string, v: string) => Promise<{ error: { message: string } | null }> } };
      };
      const { error } = await client.from(table).delete().eq(ownerColumn(table), uid);
      if (error) failed.push(`${table}: ${error.message}`);
      else deleted.push(table);
    }

    // The free 24 hours are given once per person: keep what recognises them again, as one-way hashes only.
    const { error: rememberError } = await (
      supabaseAdmin as unknown as {
        rpc(name: string, args: { _user_id: string }): PromiseLike<{ error: unknown }>;
      }
    ).rpc("free_access_remember", { _user_id: uid });
    if (rememberError && !isMissingRelationError(rememberError))
      console.error("[free-access] could not be remembered before the deletion"); // never in the way of deleting

    const { error: authErr } = await supabaseAdmin.auth.admin.deleteUser(uid);
    if (authErr) {
      console.error("deleteAccount auth failed", authErr);
      throw new Error(authErr.message || "Account deletion failed");
    }

    // Post-deletion confirmation email + owner alert (fire-and-forget).
    if (userEmail) {
      try {
        const { sendTransactionalEmailServer } = await import("@/lib/email/send.server");
        await sendTransactionalEmailServer({
          templateName: "account-deletion",
          recipientEmail: userEmail,
          idempotencyKey: `acct-del-${uid}`,
        });
      } catch (e) {
        console.error("account-deletion email failed", e);
      }
    }
    try {
      const { notifyOwner } = await import("@/lib/ops/alert.server");
      await notifyOwner({
        // The local subscription row is gone with the account: a subscription Stripe
        // did not cancel can now be found only here, and would go on charging.
        severity: stripe.notCanceled || stripe.reason === "error" ? "critical" : "warning",
        service: "account.delete",
        message: stripe.notCanceled
          ? `User ${uid} deleted their account, but Stripe did not cancel ${stripe.notCanceled.join(", ")}: cancel by hand`
          : `User ${uid} deleted their account`,
        meta: { deleted: deleted.length, failed: failed.length, stripe },
      });
    } catch {
      /* noop */
    }

    return {
      ok: true as const,
      deleted,
      failed,
      stripe,
      retained: [
        "payment records at the payment provider",
        "log of emails sent to the account's address",
        "one-way codes that show the free 24 hours were used (24 months)",
        "App Store subscription records, without the account",
        "copies in the hosting provider's backups, removed on the provider's schedule",
      ],
    };
  });

/**
 * Wipe long-term AI memory only, leaving the rest of the account intact.
 */
export const purgeAiMemoryFn = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }) => {
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const uid = context.userId;
    const tables = ["ai_memory", "ai_recommendations", "ai_patterns", "ai_feedback"] as const;
    const cleared: string[] = [];
    for (const t of tables) {
      const { error } = await supabaseAdmin.from(t).delete().eq("user_id", uid);
      if (!error) cleared.push(t);
    }
    return { ok: true as const, cleared };
  });

/**
 * Export the signed-in user's personal data as a JSON object.
 * Returns a portable snapshot per GDPR/CCPA portability requirements.
 */
export const exportAccountFn = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }) => {
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const uid = context.userId;
    const tables = [
      ...USER_TABLES,
      ...EXPORT_ONLY_TABLES,
      "subscriptions",
      "legal_acceptances",
    ] as const;
    type JsonValue = string | number | boolean | null | JsonValue[] | { [k: string]: JsonValue };
    const data: Record<string, JsonValue[]> = {};
    const client = supabaseAdmin as unknown as {
      from: (t: string) => {
        select: (c: string) => { eq: (col: string, v: string) => Promise<{ data: JsonValue[] | null; error: { message: string } | null }> };
      };
    };
    for (const t of tables) {
      const { data: rows, error } = await client.from(t).select("*").eq(ownerColumn(t), uid);
      if (!error) data[t] = rows ?? [];
    }
    const { data: userInfo } = await supabaseAdmin.auth.admin.getUserById(uid);

    // Fire-and-forget confirmation email that an export was generated.
    if (userInfo?.user?.email) {
      try {
        const { sendTransactionalEmailServer } = await import("@/lib/email/send.server");
        await sendTransactionalEmailServer({
          templateName: "data-export-ready",
          recipientEmail: userInfo.user.email,
          idempotencyKey: `export-${uid}-${Date.now()}`,
          templateData: {},
        });
      } catch (e) {
        console.error("data-export-ready email failed", e);
      }
    }

    return {
      ok: true as const,
      generatedAt: new Date().toISOString(),
      user: {
        id: uid,
        email: userInfo?.user?.email ?? null,
        createdAt: userInfo?.user?.created_at ?? null,
      },
      data,
    };
  });
