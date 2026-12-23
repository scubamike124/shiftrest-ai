// Companion TTS fetch chain: provider A -> provider B, with honest failure reasons.
//
// Pure + dependency-free on purpose (no Supabase / React imports) so it is unit
// testable and so speak.ts (the playback scheduler) only has to call it.
//
// Why this exists: the Companion used to call exactly ONE provider (OpenAI via the
// Lovable gateway by default) and treat anything that was not a clean MP3 as the
// same silent failure. `/api/tts` also answered provider failures with HTTP 200 +
// JSON, which the player cached and tried to decode as audio. Here every attempt
// is classified (auth / credits / rate_limit / config / unavailable / timeout /
// empty / offline), a failing provider cools down for a while instead of being
// latched off for the whole session, and the caller learns WHY nothing played so
// it can fall back to on-device speech and show an accurate message.

// Mirrors of src/lib/ai/consent.ts (TTS_CONSENT_HEADER) and src/lib/ai/refusal.ts
// (AI_REFUSAL.*): this file stays import-free so plain `node` can load it in tests.
// tests/voice-fallback.test.ts fails if either value drifts from its source.
export const TTS_CONSENT_HEADER = "x-restpilot-ai-consent";
const CODE_DAILY_LIMIT = "daily_limit";
const CODE_RATE_LIMITED = "rate_limited";
const CODE_PROVIDER_BUSY = "ai_provider_busy";

/** Mirror of src/lib/voice/tts-format.ts TTS_FORMAT_HEADER (drift-checked in tests/voice-streaming.test.ts). */
export const TTS_FORMAT_HEADER = "x-tts-format";

export type TtsProviderName = "openai" | "elevenlabs";

/** The progressive PCM handle (see pcm-stream.ts); only its shape is needed here. */
export type PcmStreamHandle = {
  readonly rate: number;
  cancel(): void;
};

export type TtsFailureReason =
  | "auth" // our session token was rejected (401 from our own route)
  | "consent" // the user has not allowed AI data sharing (403 + consent header): nothing was sent
  | "allowance" // the user's own AI allowance is used up (429 code daily_limit): same for every provider
  | "credits" // provider/gateway credits exhausted (402)
  | "rate_limit" // 429
  | "config" // key missing/rejected, endpoint or model not offered (route said config)
  | "unavailable" // provider down / 5xx / 4xx we cannot act on
  | "timeout" // no response headers in time
  | "empty" // 200 but not audio (JSON/HTML body) or an empty/too-small body
  | "offline"; // the device has no network

export type TtsAttempt = {
  provider: TtsProviderName;
  reason: TtsFailureReason;
  status?: number;
};

/**
 * How the audio arrived: "mp3_clip" = the whole clip (`blob`), "pcm_stream" = raw PCM that is
 * already playable while it downloads (`stream`; `blob` is null).
 */
export type TtsPath = "mp3_clip" | "pcm_stream";

export type TtsFetchResult =
  | {
      ok: true;
      blob: Blob | null;
      stream?: PcmStreamHandle;
      path: TtsPath;
      provider: TtsProviderName;
      attempts: TtsAttempt[];
    }
  | { ok: false; reason: TtsFailureReason; attempts: TtsAttempt[] };

export const TTS_ENDPOINT: Record<TtsProviderName, string> = {
  openai: "/api/tts",
  elevenlabs: "/api/tts-elevenlabs",
};

/** Time to first byte before we give up on a provider and try the next one. */
export const TTS_TIMEOUT_MS: Record<TtsProviderName, number> = {
  elevenlabs: 2500, // premium but historically stalls; fail over fast
  openai: 12000, // matches the server's upstream header timeout
};

/** A real MP3 for even one word is well over this; JSON error bodies are smaller or non-audio. */
export const MIN_AUDIO_BYTES = 256;

/** How long a provider that just failed is skipped, per failure kind. */
export const COOLDOWN_MS: Record<TtsFailureReason, number> = {
  auth: 0, // not the provider's fault — never cool a provider down for it
  offline: 0,
  consent: 0, // the user can grant permission any moment; every attempt re-checks it
  allowance: 60_000, // frees up gradually (rolling 24 h); do not hammer the route meanwhile
  credits: 10 * 60_000, // will not fix itself in seconds
  config: 10 * 60_000,
  rate_limit: 30_000,
  unavailable: 60_000,
  timeout: 60_000,
  empty: 60_000,
};

/** Most actionable reason wins when every provider failed. */
const REASON_PRIORITY: TtsFailureReason[] = [
  "offline",
  "auth",
  "consent",
  "allowance",
  "credits",
  "rate_limit",
  "config",
  "timeout",
  "unavailable",
  "empty",
];

const blockedUntil: Partial<Record<TtsProviderName, number>> = {};
/** Why each provider last cooled down (so an all-cooling chain still reports a real cause). */
const lastReason: Partial<Record<TtsProviderName, TtsFailureReason>> = {};

export function isTtsProviderCoolingDown(p: TtsProviderName, now = Date.now()): boolean {
  const t = blockedUntil[p];
  return t !== undefined && now < t;
}
/**
 * The user's own allowance was refused by ANY AI route (STT, reply, TTS). Cools both TTS
 * providers down for the allowance window so no spoken reply asks /api/tts again (the
 * on-device voice is used instead), and lets the page stop listening instead of recording
 * an utterance the next request would refuse. Ends by itself; nothing to renew.
 */
export function noteAllowanceRejected(now = Date.now(), nextFreeAt?: string | null): void {
  for (const p of ["openai", "elevenlabs"] as const) coolDown(p, "allowance", now, now);
  // Remember the server's own "more frees up at" so a tap during the window can repeat it.
  if (nextFreeAt) allowanceNextFreeAt = nextFreeAt;
}
/** The server's `next_free_at` from the latest allowance refusal, while that refusal still holds. */
export function allowanceNextFree(now = Date.now()): string | null {
  return now < allowanceUntil ? allowanceNextFreeAt : null;
}
let allowanceNextFreeAt: string | null = null;
/** True while a recent allowance refusal still holds (see noteAllowanceRejected). */
export function isAllowanceCoolingDown(now = Date.now()): boolean {
  return now < allowanceUntil;
}
let allowanceUntil = 0;
export function resetTtsProviderHealth(): void {
  allowanceUntil = 0;
  allowanceNextFreeAt = null;
  delete blockedUntil.openai;
  delete blockedUntil.elevenlabs;
  delete lastReason.openai;
  delete lastReason.elevenlabs;
  delete failStreak.openai;
  delete failStreak.elevenlabs;
  delete lastFailureAt.openai;
  delete lastFailureAt.elevenlabs;
}
/** How long a FIRST transient failure keeps a provider out (a blip should not push a whole reply to the device voice). */
export const FIRST_FAILURE_COOLDOWN_MS = 5_000;
const failStreak: Partial<Record<TtsProviderName, number>> = {};
const lastFailureAt: Partial<Record<TtsProviderName, number>> = {};

/**
 * Cool a provider down after a failure. Credits/config problems cool down for
 * long straight away; a transient failure (unavailable / timeout / empty) only
 * for a few seconds the first time, the long window after two consecutive
 * failures. Failures of requests that were already in flight when the provider
 * first failed (concurrent prefetches) do not escalate it.
 */
function coolDown(p: TtsProviderName, reason: TtsFailureReason, now: number, startedAt: number) {
  const full = COOLDOWN_MS[reason];
  if (full <= 0) return;
  const prev = lastFailureAt[p];
  const concurrent = prev !== undefined && startedAt <= prev;
  if (!concurrent) failStreak[p] = (failStreak[p] ?? 0) + 1;
  lastFailureAt[p] = now;
  const transient = reason === "unavailable" || reason === "timeout" || reason === "empty";
  const ms =
    transient && (failStreak[p] ?? 1) < 2 ? Math.min(full, FIRST_FAILURE_COOLDOWN_MS) : full;
  blockedUntil[p] = Math.max(blockedUntil[p] ?? 0, now + ms);
  lastReason[p] = reason;
  if (reason === "allowance") allowanceUntil = Math.max(allowanceUntil, now + ms);
}

/**
 * Map an HTTP status (+ the `reason` of our route's JSON envelope and the refusal
 * `code` from src/lib/ai/refusal.ts) to a failure reason. The server's `code` wins
 * over the status: a 429 can be the user's own allowance (daily_limit) or per-minute
 * limit (rate_limited), neither of which is the provider's fault.
 */
export function classifyTtsFailure(
  status: number,
  envelopeReason?: string | null,
  code?: string | null,
): TtsFailureReason {
  if (code === CODE_DAILY_LIMIT) return "allowance";
  if (code === CODE_RATE_LIMITED) return "rate_limit";
  if (envelopeReason === "credits" || status === 402) return "credits";
  if (envelopeReason === "rate_limit" || code === CODE_PROVIDER_BUSY || status === 429)
    return "rate_limit";
  if (envelopeReason === "config") return "config";
  if (status === 401) return "auth"; // from requireUser — our own Supabase session
  return "unavailable";
}

/** User-facing text per cause. Honest about what is wrong and what (if anything) to do. */
export function ttsReasonMessage(reason: string): string {
  switch (reason) {
    case "auth":
      return "Your session expired, so Aura can't speak. Sign in again to hear voice replies.";
    case "consent":
      return "AI voice is off because AI data sharing isn't allowed. Turn it on in Settings to hear voice replies. Text still works.";
    case "allowance":
      return "You've used your AI allowance for now, so voice replies are paused. Text still works.";
    case "credits":
      return "Voice replies are paused on our side (provider credits). Text still works.";
    case "rate_limit":
      return "Voice is busy right now. Try again in a moment — text still works.";
    case "config":
      return "Voice isn't set up on the server yet. Text still works.";
    case "offline":
      return "You're offline, so Aura can't speak. Text will appear when you reconnect.";
    case "timeout":
    case "unavailable":
    case "empty":
      return "The voice service isn't responding. Text still works — try again shortly.";
    case "autoplay_blocked":
      return "iOS paused audio until you tap. Tap here to hear Aura.";
    case "playback_error":
      return "Your device couldn't play that audio. Tap here to try again.";
    default:
      return "Voice playback hit an error. Text is still here — try again.";
  }
}

/** Short status-chip text per failure (reason may carry the `tts_` prefix emitted by speak.ts). */
export function ttsBadgeLabel(reason: string | null | undefined): string {
  switch ((reason ?? "").replace(/^tts_/, "")) {
    case "autoplay_blocked":
      return "Tap Aura to unlock sound";
    case "auth":
      return "Sign in again to hear voice";
    case "consent":
      return "AI voice is off — text still works";
    case "allowance":
      return "AI allowance used — text still works";
    case "credits":
      return "Voice paused — text still works";
    case "rate_limit":
      return "Voice busy — text still works";
    case "offline":
      return "Offline — text still works";
    case "config":
      return "Voice not set up — text still works";
    case "playback_error":
      return "Couldn't play audio — text still works";
    default:
      return "Voice unavailable — text still works";
  }
}

export type FetchTtsOptions = {
  text: string;
  mode: string;
  token?: string | null;
  /** Provider tried first; the other one is the fallback. */
  preferred: TtsProviderName;
  /** Per-provider voice id (OpenAI ids and ElevenLabs ids are different namespaces). */
  voices: { openai?: string | null; elevenlabs?: string | null };
  /** Is the provider usable at all (e.g. the VITE_COMPANION_ELEVENLABS kill switch)? */
  enabled?: (p: TtsProviderName) => boolean;
  /** Override per-provider time-to-first-byte (tests). */
  timeoutMs?: Partial<Record<TtsProviderName, number>>;
  /** Aborts every in-flight request (barge-in / new turn). An abort never counts as a provider failure. */
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
  now?: () => number;
  isOnline?: () => boolean;
  /**
   * Offer raw PCM (OpenAI route only). Needs `openPcm`. The server answers what the gateway really
   * delivered (`x-tts-format`); anything that is not PCM takes the whole-clip path unchanged.
   */
  streamPcm?: boolean;
  /** Opens a progressive PCM reader (pcm-stream.ts openPcmStream): null = no audio arrived. */
  openPcm?: (
    body: ReadableStream<Uint8Array>,
    o: { rate: number; signal?: AbortSignal },
  ) => Promise<PcmStreamHandle | null>;
  /** Called once per answered request (headers in), for the timing panel. Must not throw. */
  onResponse?: (info: {
    provider: TtsProviderName;
    status: number;
    headers: Headers;
    at: number;
  }) => void;
};

type Attempt =
  | { blob: Blob }
  | { stream: PcmStreamHandle }
  | { reason: TtsFailureReason; status?: number };

/** The rate of an `x-tts-format: pcm[;rate=N]` header, or null when the body is not PCM. */
function pcmRateOf(header: string | null): number | null {
  const m = /^\s*pcm(?:;\s*rate=(\d{4,6}))?\s*$/i.exec(header ?? "");
  if (!m) return null;
  const rate = m[1] ? Number(m[1]) : 24000;
  return rate >= 8000 && rate <= 96000 ? rate : null;
}

async function attemptProvider(provider: TtsProviderName, o: FetchTtsOptions): Promise<Attempt> {
  const offerPcm =
    o.streamPcm === true && provider === "openai" && typeof o.openPcm === "function";
  const doFetch = o.fetchImpl ?? fetch;
  const ctrl = new AbortController();
  const onOuterAbort = () => ctrl.abort();
  if (o.signal?.aborted) ctrl.abort();
  else o.signal?.addEventListener("abort", onOuterAbort, { once: true });
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    ctrl.abort();
  }, o.timeoutMs?.[provider] ?? TTS_TIMEOUT_MS[provider]);
  let resp: Response;
  try {
    resp = await doFetch(TTS_ENDPOINT[provider], {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(o.token ? { Authorization: `Bearer ${o.token}` } : {}),
      },
      body: JSON.stringify({
        text: o.text,
        voice: o.voices[provider] ?? undefined,
        mode: o.mode,
        ...(offerPcm ? { format: "pcm" } : {}),
      }),
      signal: ctrl.signal,
    });
  } catch {
    o.signal?.removeEventListener("abort", onOuterAbort);
    if (timedOut) return { reason: "timeout" };
    const online = o.isOnline ? o.isOnline() : typeof navigator === "undefined" || navigator.onLine;
    return { reason: online ? "unavailable" : "offline" };
  } finally {
    clearTimeout(timer); // headers arrived (or we failed): never cut the body mid-stream
  }
  try {
    o.onResponse?.({
      provider,
      status: resp.status,
      headers: resp.headers,
      at: (o.now ?? Date.now)(),
    });
  } catch {
    /* diagnostics must never affect voice */
  }
  // From here on only the outer signal (barge-in) may cut the body; drop the listener at the end.
  try {
    return await readAttempt(resp, o, offerPcm);
  } finally {
    o.signal?.removeEventListener("abort", onOuterAbort);
  }
}

async function readAttempt(resp: Response, o: FetchTtsOptions, offerPcm: boolean): Promise<Attempt> {
  const ct = (resp.headers.get("content-type") ?? "").toLowerCase();
  if (!resp.ok) {
    // The user has not allowed AI data sharing (or revoked it): the request was refused
    // before any provider was involved. Not a provider failure; the other provider
    // would be refused too.
    if (resp.status === 403 && resp.headers.get(TTS_CONSENT_HEADER) === "required") {
      return { reason: "consent", status: resp.status };
    }
    let envelopeReason: string | null = null;
    let code: string | null = null;
    if (ct.includes("application/json")) {
      try {
        const j = (await resp.json()) as { reason?: string; code?: string };
        envelopeReason = j?.reason ?? null;
        code = typeof j?.code === "string" ? j.code : null;
      } catch {
        /* non-JSON error body */
      }
    }
    return {
      reason: classifyTtsFailure(resp.status, envelopeReason, code),
      status: resp.status,
    };
  }
  // 200 is not proof of audio: legacy /api/tts answered failures with 200 + JSON.
  if (!ct.startsWith("audio/") && !ct.startsWith("application/octet-stream")) {
    return { reason: "empty", status: resp.status };
  }
  // Raw PCM (only ever answered to a request that offered it): playable while it downloads.
  const pcmRate = pcmRateOf(resp.headers.get(TTS_FORMAT_HEADER));
  if (pcmRate !== null) {
    if (!offerPcm || !o.openPcm) return { reason: "empty", status: resp.status }; // not asked for: do not guess
    try {
      const src = resp.body ?? new Blob([await resp.arrayBuffer()]).stream();
      const stream = await o.openPcm(src, { rate: pcmRate, signal: o.signal });
      if (!stream) return { reason: "empty", status: resp.status };
      return { stream };
    } catch {
      return { reason: "unavailable", status: resp.status };
    }
  }
  let blob: Blob;
  try {
    blob = await resp.blob();
  } catch {
    return { reason: "unavailable", status: resp.status };
  }
  if (blob.size < MIN_AUDIO_BYTES) return { reason: "empty", status: resp.status };
  return { blob };
}

/**
 * Try the preferred provider, then the other one. Returns audio bytes or the most
 * actionable reason why none was available. Never throws.
 */
export async function fetchSpeechAudio(o: FetchTtsOptions): Promise<TtsFetchResult> {
  const now = o.now ?? Date.now;
  const enabled = o.enabled ?? (() => true);
  // ElevenLabs is paid and is not disclosed to every user: it is only ever called
  // when the user chose it themselves (preferred === "elevenlabs"), and then OpenAI
  // is its fallback. The default chain is OpenAI -> (caller falls back to the device voice).
  const order: TtsProviderName[] =
    o.preferred === "elevenlabs" ? ["elevenlabs", "openai"] : ["openai"];
  const usable = order.filter(enabled);
  const attempts: TtsAttempt[] = [];
  const cooling: TtsProviderName[] = [];
  if (o.signal?.aborted) return { ok: false, reason: "unavailable", attempts };

  for (const provider of usable) {
    // A provider that just failed is never called again until its cool-down ends
    // (or the user taps "hear it" and resetTtsProviderHealth() runs).
    if (isTtsProviderCoolingDown(provider, now())) {
      cooling.push(provider);
      continue;
    }
    const startedAt = now();
    const r = await attemptProvider(provider, o);
    // A barge-in is not the provider's fault: no cool-down, no health update, no result.
    if (o.signal?.aborted) {
      if ("stream" in r) r.stream.cancel(); // nobody will play it: release the network reader
      return { ok: false, reason: "unavailable", attempts };
    }
    if ("stream" in r) {
      failStreak[provider] = 0;
      return { ok: true, blob: null, stream: r.stream, path: "pcm_stream", provider, attempts };
    }
    if ("blob" in r) {
      failStreak[provider] = 0;
      return { ok: true, blob: r.blob, path: "mp3_clip", provider, attempts };
    }
    attempts.push({ provider, reason: r.reason, status: r.status });
    coolDown(provider, r.reason, now(), startedAt);
    // A rejected session, a refusal about the USER (consent, allowance) or a dead network
    // fails identically on the other provider.
    if (
      r.reason === "auth" ||
      r.reason === "offline" ||
      r.reason === "consent" ||
      r.reason === "allowance"
    )
      break;
  }

  // Report the most actionable reason, including the cause that put a skipped
  // provider into cool-down, so the caller can fall back to the device voice.
  const reasons: TtsFailureReason[] = [
    ...attempts.map((a) => a.reason),
    ...cooling.map((p) => lastReason[p] ?? "unavailable"),
  ];
  if (reasons.length === 0) return { ok: false, reason: "unavailable", attempts };
  const reason = REASON_PRIORITY.find((rr) => reasons.includes(rr)) ?? "unavailable";
  return { ok: false, reason, attempts };
}
