// Background work that must finish after the response is sent.
//
// Register it with the runtime's waitUntil, ONLY on Cloudflare
// (request.runtime.cloudflare is set by nitro's cloudflare handler, srvx's
// Cloudflare adapter, or src/server.ts). On plain Node, srvx also provides
// request.waitUntil but its internal set keeps one settled promise per call, so
// registering there would retain a promise per request for the life of the
// process; the work simply runs to completion without it.
//
// Used by /api/ai (usage row + memory capture after the reply), /api/tts and
// /api/stt (the usage row is written after the audio / transcript is sent).

type WaitUntil = (p: Promise<unknown>) => void;

export function keepAlive(request: Request, work: Promise<unknown>): void {
  try {
    const r = request as Request & {
      waitUntil?: WaitUntil;
      runtime?: { cloudflare?: { context?: { waitUntil?: WaitUntil } } };
    };
    const cf = r.runtime?.cloudflare;
    if (!cf) return;
    // Never let a rejected background promise become an unhandled rejection.
    const safe = work.catch(() => undefined);
    if (typeof r.waitUntil === "function") r.waitUntil(safe);
    else cf.context?.waitUntil?.(safe);
  } catch (e) {
    console.warn("waitUntil unavailable", e);
  }
}
