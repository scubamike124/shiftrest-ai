// The gateway call for /api/tts, with the raw-PCM request and its silent fallback.
//
// The page can start a reply before the whole clip has arrived only with raw PCM. Whether the
// Lovable gateway accepts `response_format: "pcm"` is UNVERIFIED, so it is asked for as an
// OPTIMISATION and never relied on:
//   * a gateway that REJECTS the format (400/415/422: validation, nothing was generated, nothing is
//     billed) is asked again at once for mp3, and remembered as "no PCM" for a while so the next
//     turns do not pay the extra round trip;
//   * a gateway that ANSWERS with mp3 anyway is remembered the same way (see noteNotPcm);
//   * everything else (credits, rate limit, 5xx, network) is the caller's normal error handling.
//
// Pure + dependency-free: the gateway call is injected, so tests need no network and no money.

/** How long a gateway that did not deliver PCM is not asked for it again. */
export const PCM_RETRY_AFTER_MS = 30 * 60_000;

export type PcmGate = {
  /** Is PCM worth asking for right now? */
  allowed(now?: number): boolean;
  /** The gateway rejected or ignored the format. */
  noteNotPcm(now?: number): void;
  /** The gateway delivered PCM: forget earlier refusals. */
  notePcm(): void;
};

export function createPcmGate(retryAfterMs = PCM_RETRY_AFTER_MS): PcmGate {
  let blockedUntil = 0;
  return {
    allowed: (now = Date.now()) => now >= blockedUntil,
    noteNotPcm: (now = Date.now()) => {
      blockedUntil = now + retryAfterMs;
    },
    notePcm: () => {
      blockedUntil = 0;
    },
  };
}

/** The route's process-wide gate (one gateway, one answer for every user). */
export const pcmGate: PcmGate = createPcmGate();

/** Statuses that mean "I do not accept that parameter value": nothing was generated. */
const FORMAT_REJECTED = new Set([400, 415, 422]);

export type UpstreamResult = {
  upstream: Response;
  /** The format the answer was requested in. */
  requested: "pcm" | "mp3";
  /** PCM was asked for and refused, so the answer is the mp3 retry. */
  pcmRefused: boolean;
};

export async function callTtsUpstream(o: {
  wantPcm: boolean;
  gate?: PcmGate;
  now?: () => number;
  /** One gateway call with the given `response_format`. */
  call: (format: "pcm" | "mp3") => Promise<Response>;
}): Promise<UpstreamResult> {
  const gate = o.gate ?? pcmGate;
  const now = o.now ?? Date.now;
  if (!o.wantPcm || !gate.allowed(now())) {
    return { upstream: await o.call("mp3"), requested: "mp3", pcmRefused: false };
  }
  const first = await o.call("pcm");
  if (first.ok || !FORMAT_REJECTED.has(first.status)) {
    return { upstream: first, requested: "pcm", pcmRefused: false };
  }
  // The gateway does not take the format. Drop the refusal body and ask for mp3, once.
  void first.body?.cancel().catch(() => undefined);
  gate.noteNotPcm(now());
  return { upstream: await o.call("mp3"), requested: "mp3", pcmRefused: true };
}
