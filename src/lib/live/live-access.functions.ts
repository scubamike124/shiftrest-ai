import { createServerFn } from "@tanstack/react-start";
import { getRequest } from "@tanstack/react-start/server";
import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";

/** Does this account get the live voice now? The switch is in live-access.server.ts, the limits in voiceReady. */
export const hasLiveVoice = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }): Promise<boolean> => {
    const { mayUseLiveVoice } = await import("./live-access.server");
    const request = getRequest();
    if (!request || !(await mayUseLiveVoice(request)).allowed) return false;
    const { voiceReady } = await import("./start-call.server");
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    return voiceReady(supabaseAdmin as never, context.userId);
  });
