// Read-only server function behind the allowance meter. POST so no browser or
// CDN caches a number. The user is the verified session's user, never a value
// the caller sends.
import { createServerFn } from "@tanstack/react-start";
import { getRequest } from "@tanstack/react-start/server";
import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";
import type { AllowanceSnapshot } from "./allowance";

export const getAIAllowanceFn = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }): Promise<AllowanceSnapshot> => {
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const { appUsesFreeAllowance, loadAllowance } = await import("./allowance.server");
    return loadAllowance(supabaseAdmin, context.userId, new Date(), {
      free: appUsesFreeAllowance(getRequest()?.headers),
    });
  });
