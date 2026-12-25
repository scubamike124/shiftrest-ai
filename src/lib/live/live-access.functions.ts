import { createServerFn } from "@tanstack/react-start";
import { getRequest } from "@tanstack/react-start/server";
import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";

/** Does this account get the live voice? The switch and the rule are in live-access.server.ts. */
export const hasLiveVoice = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .handler(async (): Promise<boolean> => {
    const { mayUseLiveVoice } = await import("./live-access.server");
    const request = getRequest();
    return request ? (await mayUseLiveVoice(request)).allowed : false;
  });
