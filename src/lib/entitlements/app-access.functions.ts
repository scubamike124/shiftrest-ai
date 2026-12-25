import { createServerFn } from "@tanstack/react-start";
import { getRequest } from "@tanstack/react-start/server";
import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";
import type { AppAccess } from "./app-access.server";
import { OPEN_FREE_ACCESS_MESSAGES as SAY } from "./access-copy";
import { isMissingRelationError } from "./store-errors";

/** What the screens show. null: not known, or not set up yet; then nothing is shown and nothing is offered. */
export type MyAccess = AppAccess | null;

export const getMyAccess = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }): Promise<MyAccess> => {
    const [{ readAppAccess }, { supabaseAdmin }] = await Promise.all([
      import("./app-access.server"),
      import("@/integrations/supabase/client.server"),
    ]);
    return readAppAccess(supabaseAdmin, context.userId);
  });

/** The customer read the note and starts the one free window. The account comes from the session, the start from the
 *  database clock. The network address only serves the daily ceiling; the database keeps a hash of it for two days. */
export const startMyFreeAccess = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }): Promise<{ access: AppAccess } | { error: string }> => {
    try {
      const [{ parseAppAccess }, { supabaseAdmin }] = await Promise.all([
        import("./app-access.server"),
        import("@/integrations/supabase/client.server"),
      ]);
      const headers = getRequest()?.headers;
      const { data, error } = await (
        supabaseAdmin as unknown as {
          rpc(
            name: string,
            args: Record<string, unknown>,
          ): PromiseLike<{ data: unknown; error: unknown }>;
        }
      ).rpc("open_free_access", {
        _user_id: context.userId,
        _network: headers?.get("cf-connecting-ip") || headers?.get("x-real-ip") || null,
      });
      if (error) {
        console.error(
          "[free-access] start failed:",
          isMissingRelationError(error) ? "docs/storekit is not applied" : "database error",
        );
        return { error: SAY.failed };
      }
      const { reason, alert } = (data ?? {}) as { reason?: unknown; alert?: unknown };
      if (alert === 80 || alert === 100) {
        const { notifyOwner } = await import("@/lib/ops/alert.server");
        await notifyOwner({
          severity: "warning",
          service: "free-access",
          message:
            alert === 100
              ? "All free 24-hour starts of today are used: further new customers are asked to come back tomorrow. The number is in free_access_settings."
              : "80% of today's free 24-hour starts are used. The number is in free_access_settings.",
        }).catch(() => undefined); // never in the way of the customer
      }
      if (reason === "paused") {
        console.warn("[free-access] a daily ceiling is reached: no new windows for now");
        return { error: SAY.paused };
      }
      if (reason === "unconfirmed") return { error: SAY.unconfirmed };
      return { access: parseAppAccess(data) };
    } catch (error) {
      console.error(
        "[free-access] start failed:",
        error instanceof Error ? error.message : "unknown error",
      );
      return { error: SAY.failed };
    }
  });
