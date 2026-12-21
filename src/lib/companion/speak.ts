// Centralized Companion TTS gate.
//
// Every Companion TTS playback funnels through speak() / speakQueued().
// They enforce:
//   1. voiceRepliesEnabled (per-device pref)
//   2. quietHours (per-device pref)
//   3. cancel-prior policy — a newer turn supersedes any in-flight one.
//
// Audio pipeline (built ONCE, never rewired):
//   AudioBufferSource / <audio> → Gain (loudness boost)
//                               → WaveShaper (stateless soft clip)
//                               → destination + Analyser (lip-sync)
//
// All chunks of every turn (greeting AND replies) share this exact
// pipeline, so perceived loudness is identical across the session.
//
// Sentence-to-sentence timing (the "3-4 seconds of silence" fix):
//   text → speech-chunker (sentence chunks, first one small)
//        → speech-scheduler (TTS requests pipelined 2 ahead, max 2 in flight,
//          timeouts/retry/skip, cancel on stop)
//        → playback env below: decoded AudioBuffers are scheduled back to
//          back on the AudioContext clock (source.start(when)), with a plain
//          <audio> fallback when the context cannot run.

import { supabase } from "@/integrations/supabase/client";
import { inQuietHours } from "./quiet-hours";
import { loadLocalPrefs } from "./voice-action-prefs";
import { track } from "./analytics";
import { isQuietModeOn } from "@/lib/quiet-mode";
import { normalizeForSpeech } from "./speech-normalize";
import { getTtsProvider, getElevenVoice, ELEVEN_VOICES } from "./renderer-pref";
import { aiFetchBackground } from "@/lib/ai/consent-client";
import { fetchSpeechAudio, isTtsProviderCoolingDown, type TtsProviderName } from "./tts-fetch";
import { cancelDeviceSpeech, deviceSpeechSupported, pickDeviceVoice, speakOnDevice } from "./device-speech";
import { planChunks } from "./speech-chunker";
import { GaplessSpeechQueue, type SchedulerEnv } from "./speech-scheduler";
import { SpeechAudioCache } from "./speech-cache";
import { markVoice } from "./voice-timing";

// Hard env flag: explicitly disable ElevenLabs (defaults ON).
// ElevenLabs (paid) is only ever used when the user chose it in Settings
// (getTtsProvider() === "elevenlabs"); the default chain is OpenAI -> device voice.
// When it is chosen, OpenAI is the automatic fallback when EL stalls (2.5 s TTFB
// watchdog) or fails, and a failing provider cools down instead of being latched
// off (or the user's saved choice overwritten) for the session.
const ELEVENLABS_FLAG_ON =
  typeof import.meta === "undefined" ||
  ((import.meta as unknown as { env?: Record<string, string | undefined> }).env
    ?.VITE_COMPANION_ELEVENLABS ?? "on") !== "off";

// Per-session: warm the output device only on the first utterance.
// Re-running warmOutputDevice() before every chunk added perceptible latency
// between sentences on iOS Safari (the "stutter" symptom).
let outputWarmed = false;

// ── Response cache ────────────────────────────────────────────────────
// Small in-memory LRU keyed by `${provider}|${voiceId}|${mode}|${text}`.
// Skips the network and provider cost for fixed strings (greetings, brief
// intros, sleep cues) and repeated sentences, and joins a request that is
// already in flight instead of starting an identical second one.
type LocalClip = { kind: "local"; text: string; meta: ChunkMeta; voice: SpeechSynthesisVoice };
type SpeechAudio = { blob: Blob; provider: "elevenlabs" | "openai"; key: string };
const speechCache = new SpeechAudioCache<SpeechAudio>(30);

let audioUnlocked = false;
function markAudioUnlocked() {
  if (audioUnlocked) return;
  audioUnlocked = true;
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent("companion:voice-unlocked"));
  }
}

let primedAudio: HTMLAudioElement | null = null;

const SILENT_WAV =
  "data:audio/wav;base64,UklGRkQDAABXQVZFZm10IBAAAAABAAEAQB8AAIA+AAACABAAZGF0YSADAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA==";

/**
 * Best-effort iOS/Safari audio unlock. Call synchronously inside a user tap
 * before the async STT → AI → TTS chain so the later assistant reply can play.
 */
export function prepareVoicePlayback(): void {
  if (typeof window === "undefined") return;
  try { window.speechSynthesis?.getVoices(); } catch { /* OS voices unavailable */ }
  try {
    ensureAudioGraph();
    if (levelCtx && levelCtx.state === "suspended") {
      void levelCtx.resume().catch(() => undefined);
    }
    if (!primedAudio) {
      primedAudio = new Audio();
      primedAudio.preload = "auto";
      primedAudio.setAttribute("playsinline", "true");
      primedAudio.crossOrigin = "anonymous";
    }
    // Wire the primed element into the graph ONCE under the gesture so the
    // very first reply already routes through Gain → Compressor.
    wireElementIntoGraph(primedAudio);
    const audio = primedAudio;
    audio.src = SILENT_WAV;
    audio.volume = 0;
    void audio
      .play()
      .then(() => {
        if (audio.src === SILENT_WAV || audio.currentSrc === SILENT_WAV) {
          audio.pause();
          audio.currentTime = 0;
        }
        audio.volume = 1;
        markAudioUnlocked();
      })
      .catch(() => {
        audio.volume = 1;
      });
  } catch {
    /* best effort only */
  }
}

/** Awaitable resume of the shared AudioContext. Prevents the "quiet first
 *  seconds" symptom on iOS Safari where audio.play() resolves before the
 *  context has actually resumed and the graph is still silent. */
let resumeInflight: Promise<void> | null = null;
let resumeGaveUpAt = 0;
async function ensureContextRunning(): Promise<void> {
  if (!ensureAudioGraph() || !levelCtx) return;
  const ctx = levelCtx;
  if (ctx.state === "running") {
    resumeGaveUpAt = 0;
    return;
  }
  // One shared resume attempt, never one per chunk: concurrent callers join it, and
  // after it timed out the <audio> fallback takes over without waiting again for a while.
  if (resumeInflight) return resumeInflight;
  if (resumeGaveUpAt && Date.now() - resumeGaveUpAt < 5000) return;
  resumeInflight = Promise.race([
    ctx.resume().catch(() => undefined),
    // resume() can stay pending forever without a user gesture; cap the wait.
    new Promise<void>((r) => setTimeout(r, 800)),
  ])
    .then(() => {
      if (ctx.state !== "running") resumeGaveUpAt = Date.now();
    })
    .finally(() => {
      resumeInflight = null;
    });
  return resumeInflight;
}

// ── Voice status events ────────────────────────────────────────────────
type VoiceStatus = "started" | "ended" | "failed" | "skipped";
function emitStatus(status: VoiceStatus, reason?: string) {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent("companion:voice-status", { detail: { status, reason } }));
}
function emitTurnEnded() {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent("companion:turn-ended"));
}

// ── Audio graph (built ONCE, never re-wired) ─────────────────────────
// Final chain:  source → Gain → WaveShaper (stateless soft-clip) →
//               destination + Analyser (lip-sync taps off the shaper).
// We deliberately do NOT use a DynamicsCompressor in the live path: its
// internal envelope starts cold and pumps gain up over the first ~300 ms,
// which produces the "quiet greeting → loud reply" curve on iOS Safari.
// A WaveShaper is stateless, so the first sample is already at final loudness.
let levelCtx: AudioContext | null = null;
let levelAnalyser: AnalyserNode | null = null;
let levelGain: GainNode | null = null;
let levelShaper: WaveShaperNode | null = null;
let levelMakeup: GainNode | null = null;
let graphWired = false;
let levelRaf = 0;
const sourcedAudios = new WeakSet<HTMLAudioElement>();

// Pre-shaper drive — pushes the soft-clip into useful range.
// Bumped slightly (1.15 → 1.20) to compensate for ElevenLabs speaker_boost
// being disabled in normal/sleep presets. Still calm bedtime-level loudness.
const VOICE_GAIN = 1.2;
// Pre-shaper makeup — kept in the graph at unity so the soft-clip curve
// still receives the same signal path; raise to bring back headroom if needed.
const VOICE_MAKEUP = 1.0;
// OpenAI gpt-4o-mini-tts is mastered ~2–3 dB hotter than ElevenLabs turbo v2.5.
// When we fall back to OpenAI mid-session, attenuate the element to match.
const OPENAI_FALLBACK_ATTEN = 0.82;
// Ceiling trim baked into the shaper curve — keeps absolute peak ≤ 0.97
// (the audit target was < 0.98) so the destination never sees a sample at
// the digital ceiling, even on a pathological full-scale sine input.
const SHAPER_CEILING = 0.97;

function buildSoftClipCurve(samples = 2048): Float32Array {
  // tanh-shaped soft clip. Linear at low levels, rounds gently toward ±SHAPER_CEILING.
  const ab = new ArrayBuffer(samples * 4);
  const curve = new Float32Array(ab);
  const k = 1.4;
  for (let i = 0; i < samples; i++) {
    const x = (i / (samples - 1)) * 2 - 1;
    curve[i] = (Math.tanh(k * x) / Math.tanh(k)) * SHAPER_CEILING;
  }
  return curve;
}

async function warmOutputDevice(): Promise<void> {
  // Push ~40 ms of near-silent buffer through the graph so the OS audio
  // device is already running when the TTS blob's first sample arrives.
  // Prevents iOS Safari from swallowing the first ~100 ms.
  if (!levelCtx || !levelGain) return;
  try {
    const ctx = levelCtx;
    const frames = Math.max(1, Math.floor(ctx.sampleRate * 0.04));
    const buf = ctx.createBuffer(1, frames, ctx.sampleRate);
    const data = buf.getChannelData(0);
    for (let i = 0; i < frames; i++) data[i] = (Math.random() - 0.5) * 1e-4;
    const src = ctx.createBufferSource();
    src.buffer = buf;
    src.connect(levelGain);
    src.start();
  } catch {
    /* best-effort */
  }
}

let contextRecoveryWired = false;
/** iOS suspends/interrupts the context for calls, Siri, lock and backgrounding: come back when possible. */
function wireContextRecovery(ctx: AudioContext): void {
  if (contextRecoveryWired) return;
  contextRecoveryWired = true;
  try {
    ctx.onstatechange = () => onContextStateChange();
  } catch {
    /* noop */
  }
  const resume = () => {
    if (levelCtx && levelCtx.state !== "running") void levelCtx.resume?.().catch(() => undefined);
  };
  try {
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible") resume();
    });
    window.addEventListener("pageshow", resume);
  } catch {
    /* noop */
  }
}

function ensureAudioGraph(): boolean {
  if (typeof window === "undefined") return false;
  try {
    const AC: typeof AudioContext | undefined =
      window.AudioContext ??
      (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AC) return false;
    if (!levelCtx) {
      levelCtx = new AC();
      wireContextRecovery(levelCtx);
    }
    if (levelCtx.state === "suspended") levelCtx.resume().catch(() => undefined);
    if (!levelGain) {
      levelGain = levelCtx.createGain();
      levelGain.gain.value = VOICE_GAIN;
    }
    if (!levelShaper) {
      levelShaper = levelCtx.createWaveShaper();
      (levelShaper as unknown as { curve: Float32Array }).curve = buildSoftClipCurve();
      levelShaper.oversample = "2x";
    }
    if (!levelMakeup) {
      levelMakeup = levelCtx.createGain();
      levelMakeup.gain.value = VOICE_MAKEUP;
    }
    if (!levelAnalyser) {
      levelAnalyser = levelCtx.createAnalyser();
      levelAnalyser.fftSize = 256;
      levelAnalyser.smoothingTimeConstant = 0.25;
    }
    if (!graphWired) {
      // source → Gain → MakeupGain (pre-shaper) → WaveShaper → destination + Analyser
      levelGain.connect(levelMakeup);
      levelMakeup.connect(levelShaper);
      levelShaper.connect(levelCtx.destination);
      levelShaper.connect(levelAnalyser);
      graphWired = true;
    }
    return true;
  } catch {
    return false;
  }
}

function wireElementIntoGraph(audio: HTMLAudioElement): void {
  if (!ensureAudioGraph() || !levelCtx || !levelGain) return;
  if (sourcedAudios.has(audio)) return;
  try {
    const src = levelCtx.createMediaElementSource(audio);
    src.connect(levelGain);
    sourcedAudios.add(audio);
  } catch {
    /* element may already be sourced in another context — best effort */
  }
}

function emitLevel(rms: number) {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent("companion:audio-level", { detail: { rms } }));
}

// Pass 5 — peak detector. Rolling average; emit `companion:audio-peak`
// when the current sample exceeds avg * 1.6 for ≥80ms.
let peakAvg = 0;
let peakAbove = 0;
let lastPeak = 0;
function pushPeakSample(rms: number, nowMs: number) {
  peakAvg = peakAvg * 0.92 + rms * 0.08;
  if (rms > peakAvg * 1.6 && rms > 0.04) {
    peakAbove += 16; // approx rAF tick
    if (peakAbove >= 80 && nowMs - lastPeak > 350) {
      lastPeak = nowMs;
      peakAbove = 0;
      if (typeof window !== "undefined") {
        window.dispatchEvent(new CustomEvent("companion:audio-peak", { detail: { rms } }));
      }
    }
  } else {
    peakAbove = 0;
  }
}

function startLevelMeter() {
  if (typeof window === "undefined" || !levelAnalyser) return;
  const analyser = levelAnalyser;
  const buf = new Uint8Array(analyser.fftSize);
  if (levelRaf) cancelAnimationFrame(levelRaf);
  const tick = () => {
    if (!speakingNow) {
      emitLevel(0);
      levelRaf = 0;
      return;
    }
    analyser.getByteTimeDomainData(buf);
    let sum = 0;
    for (let i = 0; i < buf.length; i++) {
      const v = (buf[i] - 128) / 128;
      sum += v * v;
    }
    const rms = Math.sqrt(sum / buf.length);
    emitLevel(rms);
    pushPeakSample(rms, performance.now());
    levelRaf = requestAnimationFrame(tick);
  };
  levelRaf = requestAnimationFrame(tick);
}

function stopLevelMeter() {
  if (levelRaf) {
    cancelAnimationFrame(levelRaf);
    levelRaf = 0;
  }
  peakAvg = 0;
  peakAbove = 0;
  emitLevel(0);
}

export type SpeakOptions = {
  localLanguage?: string;
  voice?: string | null;
  source?: "assistant_reply" | "action_narration" | "manual";
  /** Pass 2 — pacing/timbre preset. Defaults to "normal".
   *  Sleep mode picks "sleep" automatically when companionMode === "sleep". */
  mode?: "normal" | "sleep" | "encouraging" | "thinking";
  /** The text is already cut into speakable chunks by the caller (the
   *  streaming reply loop); do not re-chunk it. */
  preChunked?: boolean;
  /** Extra silence after a pre-chunked piece (paragraph breath). */
  pauseAfterMs?: number;
};

// ── Provider requests ──────────────────────────────────────────────────
type ChunkMeta = {
  localLanguage?: string;
  mode: "normal" | "sleep" | "encouraging" | "thinking";
  voice: string | null;
  /** Why the provider chain produced no audio (set by requestSpeech). */
  failure?: string;
};

function isValidElevenVoice(v: string | null | undefined): v is string {
  return !!v && ELEVEN_VOICES.some((entry) => entry.id === v);
}

/**
 * Fetches (or joins, or reuses) the audio for one already-normalized chunk
 * through the provider chain in tts-fetch.ts (preferred -> other provider).
 * Returns null when no provider produced audio; `meta.failure` then holds the
 * classified reason and the scheduler's recover() hands the chunk to the
 * on-device voice.
 */
async function requestSpeech(
  spoken: string,
  meta: ChunkMeta,
  signal: AbortSignal,
): Promise<SpeechAudio | null> {
  const wantEleven =
    ELEVENLABS_FLAG_ON &&
    !isTtsProviderCoolingDown("elevenlabs") &&
    getTtsProvider() === "elevenlabs";
  const provider: TtsProviderName = wantEleven ? "elevenlabs" : "openai";
  // Guard against legacy OpenAI voice IDs (e.g. "verse") leaking into the
  // ElevenLabs endpoint. Only accept opts.voice if it matches a curated
  // ElevenLabs voice; otherwise fall back to the user's preferred voice.
  const voice =
    provider === "elevenlabs"
      ? isValidElevenVoice(meta.voice)
        ? meta.voice
        : getElevenVoice()
      : (meta.voice ?? undefined);
  const mode = meta.mode;
  const cacheKey = `${provider}|${voice ?? "-"}|${mode}|${spoken}`;
  return speechCache.get(
    cacheKey,
    async (sig) => {
      markVoice("tts_first_request");
      const { data: sess } = await supabase.auth.getSession();
      const token = sess.session?.access_token;
      // Provider chain with honest failure reasons (see tts-fetch.ts): preferred
      // provider, then the other one; non-audio 200s, 401/402/429/5xx, timeouts and
      // empty bodies are all classified instead of being fed to the decoder.
      const result = await fetchSpeechAudio({
        text: spoken,
        mode,
        token,
        preferred: provider,
        voices: {
          openai: meta.voice ?? undefined,
          elevenlabs: isValidElevenVoice(meta.voice) ? meta.voice : getElevenVoice(),
        },
        enabled: (p) => p !== "elevenlabs" || ELEVENLABS_FLAG_ON,
        // Every request goes through the AI-consent gate (Guideline 5.1.2(i)): without
        // permission nothing is sent, the refusal is classified as "consent" and the
        // chunk is spoken by the on-device voice (which sends nothing anywhere).
        fetchImpl: (input, init) => aiFetchBackground(input, init),
        signal: sig,
      });
      // A barge-in is a dead turn: no health update, no failure reason, no cache entry.
      if (sig.aborted) throw new Error("aborted");
      if (!result.ok) {
        meta.failure = result.reason;
        return null;
      }
      // The page waits for the whole clip, so this is "first clip received", not the first byte.
      markVoice("tts_first_audio_byte");
      const servedKey = `${result.provider}|${voice ?? "-"}|${mode}|${spoken}`;
      const served: SpeechAudio = { blob: result.blob, provider: result.provider, key: servedKey };
      // Cached under the provider that really served it (below), never under the
      // requested provider's key when a fallback provider answered.
      speechCache.put(servedKey, served);
      return served;
    },
    signal,
    (v) => v.provider === provider,
  );
}

// ── Playback env: gapless AudioBuffer scheduling + sequential fallbacks ─
// "web"    decoded AudioBuffer scheduled on the AudioContext clock (gapless)
// "html"   plain <audio> element (context cannot run / clip cannot be decoded)
// "device" the iPhone's own voice (speechSynthesis) for a chunk no provider could speak
//
// Ordering rule: chunks play strictly in reply order. A run of "web" chunks is
// scheduled back to back on the audio clock; a non-web chunk is a BARRIER: it
// starts only after every scheduled web clip has ended, and web chunks behind it
// are scheduled only after it has ended. (Scheduling them at the old tail time
// made a device-voice chunk and the next clip talk over each other.)
type Playable =
  | LocalClip
  | { kind: "web"; buffer: AudioBuffer; atten: number }
  | { kind: "html"; blob: Blob; atten: number; key: string }
  | { kind: "device"; text: string; mode: string; cause: string };

/** A playback failure with the reason the UI should show (tts_<cause>, …). */
class SpeechFailure extends Error {
  reason: string;
  constructor(reason: string) {
    super(reason);
    this.reason = reason;
  }
}

/** The audio session was interrupted (call, Siri, lock, backgrounding) and never came back in time. */
class InterruptedError extends Error {
  constructor() {
    super("audio interrupted");
  }
}

/** Safety margin when (re)starting after silence, so start(when) is never in the past. */
const START_SAFETY_S = 0.03;
/** After the audio clock says a clip should be over, wait this long for `onended` before counting it ended. */
const END_MARGIN_MS = 400;
/** A context that stays non-running this long while clips are scheduled is considered interrupted. */
let stallGiveUpMs = 4000;
/** How long a hung <audio>.play() may take to start before the chunk is failed. */
let htmlStartTimeoutMs = 8000;
/** Test hook: shorten the interruption grace period. */
export function setStallGiveUpMsForTests(ms: number): void {
  stallGiveUpMs = ms;
  htmlStartTimeoutMs = ms * 2;
}

type Hooks = { onStart(): void; onEnd(): void; onError(e: unknown): void };
type EnvItem = { p: Playable; index: number; leadMs: number } & Hooks;
type WebRec = {
  src: AudioBufferSourceNode;
  gain: GainNode;
  hooks: Hooks;
  end: number;
  done: boolean;
  startTimer?: ReturnType<typeof setTimeout>;
  wdTimer?: ReturnType<typeof setTimeout>;
};

let webTail = 0; // AudioContext time at which the last scheduled clip ends
const webActive = new Set<WebRec>();
const envQueue: EnvItem[] = [];
let nonWebRunning = false;
let envGen = 0;
let envTimer: ReturnType<typeof setTimeout> | null = null;
let stallTimer: ReturnType<typeof setTimeout> | null = null;
let htmlUrl: string | null = null;

function decodeAudioBuffer(ctx: AudioContext, data: ArrayBuffer): Promise<AudioBuffer> {
  // Older WebKit only has the callback form of decodeAudioData.
  return new Promise<AudioBuffer>((resolve, reject) => {
    try {
      const maybe = ctx.decodeAudioData(data, resolve, reject);
      if (maybe && typeof (maybe as Promise<AudioBuffer>).then === "function") {
        (maybe as Promise<AudioBuffer>).then(resolve, reject);
      }
    } catch (e) {
      reject(e);
    }
  });
}

function runHtml(p: Extract<Playable, { kind: "html" }>, h: Hooks, gen: number, done: () => void) {
  ensureAudioGraph();
  if (!primedAudio) {
    primedAudio = new Audio();
    primedAudio.preload = "auto";
    primedAudio.setAttribute("playsinline", "true");
    primedAudio.crossOrigin = "anonymous";
  }
  wireElementIntoGraph(primedAudio);
  const audio = primedAudio;
  audio.volume = p.atten;
  const url = URL.createObjectURL(p.blob);
  htmlUrl = url;
  audio.src = url;
  const release = () => {
    if (htmlUrl === url) {
      URL.revokeObjectURL(url);
      htmlUrl = null;
    }
  };
  // A hung play() / a lost `ended` must not block every later chunk: watchdogs end the clip.
  let finished = false;
  const wd: { start?: ReturnType<typeof setTimeout>; end?: ReturnType<typeof setTimeout> } = {};
  const finish = (fn: () => void) => {
    if (finished || gen !== envGen) return;
    finished = true;
    clearTimeout(wd.start);
    clearTimeout(wd.end);
    release();
    fn();
    done();
  };
  wd.start = setTimeout(
    () => finish(() => h.onError(new Error("audio start timeout"))),
    htmlStartTimeoutMs,
  );
  audio.onended = () => finish(() => h.onEnd());
  audio.onerror = () =>
    finish(() => {
      speechCache.delete(p.key); // an undecodable clip must not be served again
      h.onError(new Error("audio element error"));
    });
  audio
    .play()
    .then(() => {
      if (gen !== envGen || finished) return;
      clearTimeout(wd.start);
      markAudioUnlocked();
      h.onStart();
      const d = audio.duration;
      wd.end = setTimeout(
        () => {
          try {
            audio.pause();
          } catch {
            /* noop */
          }
          finish(() => h.onEnd());
        },
        (Number.isFinite(d) && d > 0 ? d * 1000 : 60_000) + 3000,
      );
    })
    .catch((e) =>
      finish(() => {
        if (!(e instanceof DOMException && e.name === "NotAllowedError")) speechCache.delete(p.key);
        h.onError(e);
      }),
    );
}

// A local utterance occupies the same ordering barrier as an HTML clip.
let localFallback: AbortController | null = null;
let localUnavailable = false;
async function runLocal(p: LocalClip, h: Hooks, gen: number, done: () => void) {
  let started = false;
  const result = localUnavailable ? "unsupported" : await speakOnDevice(p.text, {
    localVoice: p.voice, lang: p.voice.lang, startTimeoutMs: 800,
    rate: p.meta.mode === "sleep" ? 0.9 : 1,
    onStart: () => {
      if (gen !== envGen) return;
      started = true;
      markVoice("local_started");
      h.onStart();
    },
  });
  if (gen !== envGen) return;
  if (started) {
    // Never replay words that may already have been heard.
    if (result === "spoken") h.onEnd();
    else h.onError(new SpeechFailure("device_interrupted"));
    done();
    return;
  }
  // A silent WebView gets one ordinary provider request, never a paid race.
  localUnavailable = true;
  const ctrl = new AbortController();
  localFallback = ctrl;
  try {
    const audio = await requestSpeech(p.text, p.meta, ctrl.signal);
    if (gen !== envGen) return;
    if (!audio) throw new SpeechFailure("tts_" + (p.meta.failure ?? "unavailable"));
    runHtml({ kind: "html", blob: audio.blob, key: audio.key,
      atten: audio.provider === "openai" ? OPENAI_FALLBACK_ATTEN : 1 }, h, gen, done);
  } catch (err) {
    if (gen === envGen) { h.onError(err); done(); }
  } finally {
    if (localFallback === ctrl) localFallback = null;
  }
}

function runDevice(
  p: Extract<Playable, { kind: "device" }>,
  h: Hooks,
  gen: number,
  done: () => void,
) {
  // Last link of the chain: the device's own voice (no network, no key, no cost).
  void speakOnDevice(p.text, {
    rate: p.mode === "sleep" ? 0.9 : 1,
    onStart: () => {
      if (gen === envGen) h.onStart();
    },
  }).then((result) => {
    if (gen !== envGen) return;
    track({ event: "voice_fallback", via: "device", cause: p.cause, result });
    if (result === "spoken") {
      window.dispatchEvent(
        new CustomEvent("companion:voice-degraded", { detail: { via: "device", cause: p.cause } }),
      );
      h.onEnd();
    } else if (result === "blocked") {
      // The OS needs a tap (same as <audio>).
      h.onError(new DOMException("device voice needs a tap", "NotAllowedError"));
    } else {
      h.onError(new SpeechFailure(`tts_${p.cause}`));
    }
    done();
  });
}

function finishWeb(rec: WebRec, error?: unknown): void {
  if (rec.done) return;
  rec.done = true;
  if (rec.startTimer) clearTimeout(rec.startTimer);
  if (rec.wdTimer) clearTimeout(rec.wdTimer);
  webActive.delete(rec);
  rec.src.onended = null;
  try {
    if (error !== undefined) rec.src.stop();
  } catch {
    /* noop */
  }
  try {
    rec.src.disconnect();
    rec.gain.disconnect();
  } catch {
    /* noop */
  }
  if (error !== undefined) rec.hooks.onError(error);
  else rec.hooks.onEnd();
  if (webActive.size === 0 && stallTimer) {
    clearTimeout(stallTimer);
    stallTimer = null;
  }
  pumpEnv();
}

/** The context stayed non-running: end every scheduled clip as interrupted so the scheduler can recover them. */
function failStuckClips(): void {
  stallTimer = null;
  if (!levelCtx || levelCtx.state === "running") return;
  const now = levelCtx.currentTime;
  for (const rec of [...webActive]) {
    // A clip the audio clock has already played to its end was audible: it is done,
    // not interrupted. Only a clip cut part-way is recovered (replayed in full).
    if (rec.end <= now) finishWeb(rec);
    else finishWeb(rec, new InterruptedError());
  }
}

/** Called on AudioContext statechange: arm / disarm the interruption grace timer. */
function onContextStateChange(): void {
  const ctx = levelCtx;
  if (!ctx) return;
  if (ctx.state === "running") {
    if (stallTimer) clearTimeout(stallTimer);
    stallTimer = null;
    resumeGaveUpAt = 0;
    return;
  }
  // 'suspended' / 'interrupted' (call, Siri, lock, backgrounding): try to come back, but
  // do not leave scheduled clips (and the UI) hanging forever.
  void ctx.resume?.().catch(() => undefined);
  if (webActive.size > 0 && !stallTimer) stallTimer = setTimeout(failStuckClips, stallGiveUpMs);
}

function armWatchdog(rec: WebRec): void {
  const ctx = levelCtx;
  if (!ctx) return;
  const check = () => {
    if (rec.done) return;
    const remainingMs = (rec.end - ctx.currentTime) * 1000;
    if (remainingMs > 50) {
      // Not over by the audio clock (it is frozen while interrupted): look again later.
      if (ctx.state !== "running" && webActive.size > 0 && !stallTimer) {
        stallTimer = setTimeout(failStuckClips, stallGiveUpMs);
      }
      rec.wdTimer = setTimeout(check, Math.min(remainingMs + END_MARGIN_MS, 2000));
      return;
    }
    // The audio clock says it is over but `onended` never came: count it as ended.
    finishWeb(rec);
  };
  rec.wdTimer = setTimeout(check, Math.max(0, (rec.end - ctx.currentTime) * 1000) + END_MARGIN_MS);
}

function scheduleWeb(p: Extract<Playable, { kind: "web" }>, item: EnvItem): void {
  const ctx = levelCtx;
  if (!ctx || !levelGain) {
    item.onError(new Error("audio graph unavailable"));
    return;
  }
  if (!outputWarmed) {
    void warmOutputDevice();
    outputWarmed = true;
  }
  const earliest = ctx.currentTime + START_SAFETY_S;
  // Back to back with the previous clip when it is still running; otherwise
  // (first clip, after a barrier, or we ran dry) start as soon as safely possible.
  const start = webTail > earliest && webActive.size > 0 ? webTail + item.leadMs / 1000 : earliest;
  const end = start + p.buffer.duration;
  webTail = end;
  const src = ctx.createBufferSource();
  src.buffer = p.buffer;
  const gain = ctx.createGain();
  gain.gain.value = p.atten;
  src.connect(gain);
  gain.connect(levelGain);
  const rec: WebRec = { src, gain, hooks: item, end, done: false };
  webActive.add(rec);
  // "Started" is driven by the AUDIO clock, not wall time, so the avatar text/visemes
  // never run ahead while the context is frozen by an interruption.
  const tick = () => {
    if (rec.done) return;
    const remainingMs = (start - ctx.currentTime) * 1000;
    if (remainingMs <= 5) item.onStart();
    else rec.startTimer = setTimeout(tick, Math.max(10, remainingMs));
  };
  tick();
  src.onended = () => finishWeb(rec);
  try {
    src.start(start);
  } catch (e) {
    finishWeb(rec, e);
    return;
  }
  armWatchdog(rec);
}

function startNonWeb(item: EnvItem & { p: Exclude<Playable, { kind: "web" }> }): void {
  nonWebRunning = true;
  const gen = envGen;
  const done = () => {
    if (gen !== envGen) return;
    nonWebRunning = false;
    pumpEnv();
  };
  const go = () => {
    envTimer = null;
    if (gen !== envGen) return;
    if (item.p.kind === "html") runHtml(item.p, item, gen, done);
    else if (item.p.kind === "local") void runLocal(item.p, item, gen, done);
    else runDevice(item.p, item, gen, done);
  };
  if (item.leadMs > 0) envTimer = setTimeout(go, item.leadMs);
  else go();
}

function pumpEnv(): void {
  for (;;) {
    if (nonWebRunning) return;
    const item = envQueue[0];
    if (!item) return;
    if (item.p.kind === "web") {
      envQueue.shift();
      scheduleWeb(item.p, item);
      continue;
    }
    // Barrier: wait until every scheduled web clip has ended (finishWeb re-pumps).
    if (webActive.size > 0) return;
    envQueue.shift();
    startNonWeb(item as EnvItem & { p: Exclude<Playable, { kind: "web" }> });
    return;
  }
}

const playbackEnv: SchedulerEnv<SpeechAudio | LocalClip, Playable> = {
  now: () => (typeof performance !== "undefined" ? performance.now() : Date.now()),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),

  async decode(a) {
    if ("kind" in a) return a;
    const atten = a.provider === "openai" ? OPENAI_FALLBACK_ATTEN : 1;
    await ensureContextRunning();
    if (levelCtx && levelCtx.state === "running") {
      try {
        const bytes = await a.blob.arrayBuffer();
        const buffer = await decodeAudioBuffer(levelCtx, bytes);
        return { kind: "web", buffer, atten };
      } catch (e) {
        console.warn("[speak] decodeAudioData failed, using <audio> for this chunk", e);
        speechCache.delete(a.key);
      }
    }
    return { kind: "html", blob: a.blob, atten, key: a.key };
  },

  enqueue(p, o) {
    const item: EnvItem = {
      p,
      index: o.index,
      leadMs: o.leadMs,
      onStart: o.onStart,
      onEnd: o.onEnd,
      onError: o.onError,
    };
    // Keep reply order: a replacement for an earlier chunk (e.g. one cut by an
    // interruption) goes BEFORE the queued chunks that follow it, never at the end.
    const at = envQueue.findIndex((q) => q.index > item.index);
    if (at === -1) envQueue.push(item);
    else envQueue.splice(at, 0, item);
    pumpEnv();
  },

  stopAll() {
    envGen++;
    localFallback?.abort();
    localFallback = null;
    envQueue.length = 0;
    nonWebRunning = false;
    for (const rec of [...webActive]) {
      rec.done = true;
      if (rec.startTimer) clearTimeout(rec.startTimer);
      if (rec.wdTimer) clearTimeout(rec.wdTimer);
      rec.src.onended = null;
      try {
        rec.src.stop();
      } catch {
        /* noop */
      }
      try {
        rec.src.disconnect();
        rec.gain.disconnect();
      } catch {
        /* noop */
      }
    }
    webActive.clear();
    webTail = 0;
    if (stallTimer) {
      clearTimeout(stallTimer);
      stallTimer = null;
    }
    if (envTimer) {
      clearTimeout(envTimer);
      envTimer = null;
    }
    cancelDeviceSpeech();
    try {
      primedAudio?.pause();
    } catch {
      /* noop */
    }
    if (htmlUrl) {
      URL.revokeObjectURL(htmlUrl);
      htmlUrl = null;
    }
  },
};

// ── Turns ──────────────────────────────────────────────────────────────
type SpeechQueue = GaplessSpeechQueue<SpeechAudio | LocalClip, Playable, ChunkMeta>;
let turnId = 0;
let activeQueue: SpeechQueue | null = null;
let speakingNow = false;

function createQueue(): SpeechQueue {
  const q: SpeechQueue = new GaplessSpeechQueue<SpeechAudio | LocalClip, Playable, ChunkMeta>(
    playbackEnv,
    async (text, meta, signal) => {
      if (meta?.localLanguage && !localUnavailable && getTtsProvider() !== "elevenlabs") {
        try {
          const voices = window.speechSynthesis.getVoices().filter(v => v.localService);
          const voice = pickDeviceVoice(voices, meta.localLanguage);
          if (voice && deviceSpeechSupported()) {
            markVoice("local_requested");
            return { kind: "local" as const, text, voice, meta };
          }
        } catch { /* Fall through to the existing provider chain. */ }
      }
      return requestSpeech(text, meta ?? { mode: "normal", voice: null }, signal);
    },
    {
      onStart: (chunk) => {
        if (activeQueue !== q) return;
        // The avatar computes its viseme sequence from this text; firing it
        // when the chunk becomes audible keeps the mouth in step (it used to
        // fire before the network request, seconds ahead of the sound).
        window.dispatchEvent(
          new CustomEvent("companion:speaking-text", {
            detail: { text: chunk.text, mode: chunk.meta?.mode ?? "normal" },
          }),
        );
        if (!speakingNow) {
          speakingNow = true;
          markVoice("playback_start");
          track({ event: "voice_played", chars: chunk.text.length });
          emitStatus("started");
          startLevelMeter();
        }
      },
      // A chunk no provider could speak (every provider failed, or it is very
      // late, or it cannot be decoded) is spoken by the device voice instead of
      // being dropped. Playback errors of provider audio are not recovered here.
      recover: (chunk, reason, error) => {
        if (activeQueue !== q) return null;
        const interrupted = reason === "playback" && error instanceof InterruptedError;
        if (reason !== "failed" && reason !== "late" && reason !== "decode" && !interrupted) {
          return null;
        }
        if (!deviceSpeechSupported()) return null;
        const cause = chunk.meta?.failure ?? (reason === "late" ? "timeout" : "unavailable");
        return { kind: "device", text: chunk.text, mode: chunk.meta?.mode ?? "normal", cause };
      },
      onSkip: (chunk, reason, error) => {
        if (activeQueue !== q) return;
        let failure: string;
        if (error instanceof SpeechFailure) failure = error.reason;
        else if (reason === "playback") {
          // NotAllowedError = the OS wants a tap (autoplay policy, or the audio
          // session was interrupted by a call / backgrounding). Anything else is a
          // real playback error (e.g. NotSupportedError: undecodable data) and
          // must not ask for a tap.
          const name = error instanceof DOMException ? error.name : "";
          failure = name === "NotAllowedError" ? "autoplay_blocked" : "playback_error";
        } else
          failure = `tts_${chunk.meta?.failure ?? (reason === "late" ? "timeout" : "unavailable")}`;
        if (failure.startsWith("tts_")) track({ event: "voice_skipped", reason: "tts_error" });
        emitStatus("failed", failure);
      },
      onDrained: () => {
        if (activeQueue !== q) return;
        activeQueue = null;
        speakingNow = false;
        stopLevelMeter();
        emitStatus("ended");
        emitTurnEnded();
      },
    },
    // The provider chain bounds each request itself (per-provider first-byte
    // timeouts, then the other provider), so the scheduler's own timeout is only
    // a backstop and must not retry a whole chain.
    { requestTimeoutMs: 30_000, maxAttempts: 1, lateSkipMs: 12_000 },
  );
  return q;
}

/** Normalizes a raw chunk for the TTS provider and hands it to the queue. */
function addChunk(q: SpeechQueue, raw: string, opts: SpeakOptions, pauseAfterMs: number): void {
  const prefs = loadLocalPrefs();
  const mode = opts.mode ?? (prefs.companionMode === "sleep" ? "sleep" : "normal");
  const spoken = normalizeForSpeech(raw, mode === "sleep" ? "sleep" : "normal");
  if (!spoken.trim()) return;
  q.add(spoken, { pauseAfterMs, meta: { mode, voice: opts.voice ?? null, localLanguage: opts.localLanguage } });
}

function enqueueText(q: SpeechQueue, text: string, opts: SpeakOptions): void {
  if (opts.preChunked) {
    addChunk(q, text, opts, opts.pauseAfterMs ?? 0);
    return;
  }
  for (const c of planChunks(text)) addChunk(q, c.text, opts, c.pauseAfterMs);
}

/** Silences and forgets the current turn. Returns true when something was audible. */
function cancelActiveTurn(): boolean {
  turnId += 1;
  const q = activeQueue;
  activeQueue = null;
  q?.stop();
  cancelDeviceSpeech();
  const wasSpeaking = speakingNow;
  speakingNow = false;
  stopLevelMeter();
  return wasSpeaking;
}

export function stopSpeaking(): void {
  cancelActiveTurn();
  emitStatus("ended");
}

export function beginSpeakTurn(): number {
  stopSpeaking();
  return ++turnId;
}

/** Speaks `text` now, superseding anything already speaking. Resolves when it has been spoken. */
export async function speak(text: string, opts: SpeakOptions = {}): Promise<void> {
  if (typeof window === "undefined") return;
  const t = text?.trim();
  if (!t) {
    track({ event: "voice_skipped", reason: "empty" });
    emitStatus("skipped", "empty");
    emitTurnEnded();
    return;
  }
  const prefs = loadLocalPrefs();
  if (!prefs.voiceRepliesEnabled) {
    track({ event: "voice_skipped", reason: "disabled" });
    emitStatus("skipped", "disabled");
    emitTurnEnded();
    return;
  }
  if (inQuietHours(prefs.quietHours) || isQuietModeOn()) {
    track({ event: "voice_skipped", reason: "quiet_hours" });
    emitStatus("skipped", "quiet_hours");
    emitTurnEnded();
    return;
  }
  // A newer turn supersedes the current one (no "ended" unless it was audible).
  if (cancelActiveTurn()) emitStatus("ended");
  const q = createQueue();
  activeQueue = q;
  enqueueText(q, t, opts);
  if (q.chunks.length === 0) {
    // Nothing speakable survived normalization (emoji only, a bare link…).
    activeQueue = null;
    emitStatus("skipped", "empty");
    emitTurnEnded();
    return;
  }
  await q.whenDrained();
}

/**
 * Appends `text` to the current turn (starting one if needed); chunks play back to back.
 * Returns true if something speakable was enqueued, so callers know whether a
 * "turn ended" event will follow. False when voice is off / quiet, or when the
 * text normalizes to nothing (emoji only, a bare link…): nothing will play or drain.
 */
export function speakQueued(text: string, opts: SpeakOptions = {}): boolean {
  if (typeof window === "undefined") return false;
  const t = text?.trim();
  if (!t) return false;
  const prefs = loadLocalPrefs();
  if (!prefs.voiceRepliesEnabled) {
    emitStatus("skipped", "disabled");
    return false;
  }
  if (inQuietHours(prefs.quietHours) || isQuietModeOn()) {
    emitStatus("skipped", "quiet_hours");
    return false;
  }
  let created = false;
  if (!activeQueue || activeQueue.isStopped) {
    turnId = turnId || 1;
    activeQueue = createQueue();
    created = true;
  }
  const q = activeQueue;
  const before = q.chunks.length;
  enqueueText(q, t, opts);
  if (q.chunks.length > before) return true;
  // Nothing survived normalization: drop a queue we just opened so it cannot linger.
  if (created && q.chunks.length === 0) activeQueue = null;
  return false;
}
