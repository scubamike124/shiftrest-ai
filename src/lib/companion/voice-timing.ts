// Privacy-safe voice timing for the Companion (issue #108).
//
// Records WHEN each stage of a spoken turn happened, as monotonic millisecond
// timestamps, and derives how long each stage took. Numbers only: no audio, no
// transcript, no reply text, no address, no user id. Kept in memory for the
// last 20 turns of this page, shown only in the on-device debug readout
// (?voiceDebug=1, or a long press on the voice status line), and never sent to
// the server, to analytics or to GitHub.
//
// Pure + dependency-free (no React, no browser globals needed) so plain `node`
// and `bun test` can load it. The Companion marks stages through the shared
// `voiceTiming` instance; tests build their own with a fake clock.

export const VOICE_MARKS = [
  "speech_end", // last voiced audio, including on manual stop
  "local_requested",
  "local_started",
  "recorder_stopped", // recorder closed and the WAV is encoded
  "stt_request_start", // POST /api/stt is about to be sent
  "stt_response", // /api/stt answered (transcript text is NOT recorded)
  "ai_request_start", // POST /api/ai is about to be sent
  "ai_first_token", // first streamed token of the reply arrived
  "ai_done", // the reply stream finished
  "tts_first_request", // first TTS request of the reply left the page
  "tts_response_headers", // the TTS route answered (headers in): the server round trip, before any audio
  "tts_first_audio_byte", // first playable TTS audio: the whole clip (mp3) or the first ~250 ms (streamed PCM)
  "playback_start", // the first reply sound started
] as const;
export type VoiceMark = (typeof VOICE_MARKS)[number];

const SOUND_MARKS: ReadonlySet<VoiceMark> = new Set<VoiceMark>([
  "local_requested", "local_started",
  "tts_first_request",
  "tts_response_headers",
  "tts_first_audio_byte",
  "playback_start",
]);

export type TurnKind = "tap" | "hands_free" | "typed";
export type EndReason = "silence" | "no_speech" | "max_length" | "manual";
/** Where the words came from: the phone's own recogniser, or the network /api/stt call. */
export type SttPath = "native" | "network";

export type VoiceTurn = {
  /** 1-based number of this turn in the page session. */
  n: number;
  kind: TurnKind;
  /** First spoken turn of the page session (cold caches, cold connections). */
  firstOfSession: boolean;
  /** How the recording ended (why the page stopped listening). */
  endReason: EndReason | null;
  /** Monotonic ms per mark (first occurrence wins). */
  marks: Partial<Record<VoiceMark, number>>;
  /** Set only when known: which speech-to-text path produced this turn's words. */
  sttPath?: SttPath;
  /** Set only when the spoken "one moment" cue played during this turn. */
  lateCue?: boolean;
  /** Set only when known: how the first reply audio reached the phone. */
  ttsPath?: TtsPlayPath;
  /** Set only when the browser reports it: AudioContext.outputLatency at the first reply sound (ms). */
  outputLatencyMs?: number;
  server?: Partial<
    Record<"stt" | "ai" | "tts", { prepare: number; upstream: number; usage?: number }>
  >;
};

/** How the first reply audio arrived: streamed raw PCM (playing while it downloads) or a whole mp3 clip. */
export type TtsPlayPath = "pcm_stream" | "mp3_clip";

/** One stage = the time between two marks. */
export const STAGES = [
  { id: "endpointing", label: "Wait for silence", from: "speech_end", to: "recorder_stopped" },
  { id: "upload_prep", label: "Prepare upload", from: "recorder_stopped", to: "stt_request_start" },
  { id: "local_queue", label: "First sentence ready", from: "ai_first_token", to: "local_requested" },
  { id: "local_start", label: "Device voice start", from: "local_requested", to: "local_started" },
  { id: "stt_wait", label: "Speech to text", from: "stt_request_start", to: "stt_response" },
  { id: "to_ai", label: "Hand-off to AI", from: "stt_response", to: "ai_request_start" },
  { id: "ai_first_token", label: "AI first word", from: "ai_request_start", to: "ai_first_token" },
  {
    id: "to_tts",
    label: "First sentence to voice",
    from: "ai_first_token",
    to: "tts_first_request",
  },
  { id: "tts_clip", label: "Voice clip", from: "tts_first_request", to: "tts_first_audio_byte" },
  // Overlaps tts_clip (not part of the chain sum): the server round trip alone, before any audio.
  { id: "tts_ttfb", label: "Voice server answer", from: "tts_first_request", to: "tts_response_headers" },
  { id: "to_sound", label: "Decode + start", from: "tts_first_audio_byte", to: "playback_start" },
  { id: "ai_total", label: "AI full reply", from: "ai_request_start", to: "ai_done" },
] as const satisfies readonly { id: string; label: string; from: VoiceMark; to: VoiceMark }[];
export type StageId = (typeof STAGES)[number]["id"];

/** "Time to first sound": the end of the user's speech to the first reply sound. */
export const TOTAL_ID = "time_to_first_sound" as const;

/** Stages that add up to the time to first sound (ai_total overlaps the others). */
export const CHAIN_STAGE_IDS: readonly StageId[] = [
  "endpointing", "upload_prep", "local_queue", "local_start",
  "stt_wait",
  "to_ai",
  "ai_first_token",
  "to_tts",
  "tts_clip",
  "to_sound",
];

export type TurnDurations = Partial<Record<StageId | typeof TOTAL_ID, number>>;

const round = (n: number) => Math.round(n);

/** Stage durations in whole ms; a stage is absent when either mark is missing. */
export function durationsOf(turn: VoiceTurn): TurnDurations {
  const out: TurnDurations = {};
  for (const s of STAGES) {
    const a = turn.marks[s.from];
    const b = turn.marks[s.to];
    if (a !== undefined && b !== undefined && b >= a) out[s.id] = round(b - a);
  }
  const start = turn.marks.speech_end ?? turn.marks.ai_request_start;
  const end = turn.marks.playback_start;
  if (start !== undefined && end !== undefined && end >= start) out[TOTAL_ID] = round(end - start);
  return out;
}

/** Linear-interpolated percentile of a list of numbers (p in 0..100). */
export function percentile(values: readonly number[], p: number): number | null {
  if (values.length === 0) return null;
  const s = [...values].sort((a, b) => a - b);
  if (s.length === 1) return s[0];
  const rank = (Math.min(100, Math.max(0, p)) / 100) * (s.length - 1);
  const lo = Math.floor(rank);
  const hi = Math.ceil(rank);
  return round(s[lo] + (s[hi] - s[lo]) * (rank - lo));
}

export type StageStats = { n: number; p50: number; p90: number; p95: number };

/** p50 / p95 per stage (and for the total) over the given turns. */
export function statsOf(
  turns: readonly VoiceTurn[],
): Partial<Record<StageId | typeof TOTAL_ID, StageStats>> {
  const per: Record<string, number[]> = {};
  for (const t of turns) {
    for (const [k, v] of Object.entries(durationsOf(t))) (per[k] ??= []).push(v as number);
  }
  const out: Partial<Record<StageId | typeof TOTAL_ID, StageStats>> = {};
  for (const [k, vs] of Object.entries(per)) {
    out[k as StageId] = {
      n: vs.length,
      p50: percentile(vs, 50) as number,
      p90: percentile(vs, 90) as number,
      p95: percentile(vs, 95) as number,
    };
  }
  return out;
}

/** Which chain stage cost the most in this turn (for the one-line summary). */
export function slowestStage(turn: VoiceTurn): { id: StageId; label: string; ms: number } | null {
  const d = durationsOf(turn);
  let best: { id: StageId; label: string; ms: number } | null = null;
  for (const id of CHAIN_STAGE_IDS) {
    const ms = d[id];
    if (ms === undefined) continue;
    if (!best || ms > best.ms) best = { id, label: STAGES.find((s) => s.id === id)!.label, ms };
  }
  return best;
}

const sec = (ms: number) => `${(ms / 1000).toFixed(1)} s`;

/** The one-line "time to first sound" summary shown at the top of the readout. */
export function summaryLine(turns: readonly VoiceTurn[]): string {
  const done = turns.filter((t) => durationsOf(t)[TOTAL_ID] !== undefined);
  if (done.length === 0) return "No completed voice turn yet.";
  const last = done[done.length - 1];
  const total = durationsOf(last)[TOTAL_ID] as number;
  const worst = slowestStage(last);
  const st = statsOf(done)[TOTAL_ID];
  const parts = [`Time to first sound: ${sec(total)}`];
  if (worst) parts.push(`slowest: ${worst.label} ${sec(worst.ms)}`);
  if (st && st.n > 1)
    parts.push(`p50 ${sec(st.p50)}, p90 ${sec(st.p90)}, p95 ${sec(st.p95)} over ${st.n} turns`);
  return parts.join(" · ");
}

/** Owner acceptance: median time to first sound (ms), measured on the phone. */
export const FIRST_SOUND_TARGET_MS = 3000;
/** How many of the latest completed turns the "Voice timing" panel summarises. */
export const PANEL_TURNS = 10;

/** Middle value of a list (mean of the two middle ones when even), whole ms; null when empty. */
export function medianOf(values: readonly number[]): number | null {
  return percentile(values, 50);
}

/** Largest value of a list; null when empty. */
export function worstOf(values: readonly number[]): number | null {
  return values.length ? Math.max(...values) : null;
}

/** One line of the per-turn table (all ms; null = that stage was not marked). */
export type TurnRow = {
  n: number;
  kind: TurnKind;
  /** Wait for silence: the app waiting to be sure you finished. */
  endpoint: number | null;
  /** Upload + speech to text. */
  stt: number | null;
  /** /api/ai request until the first word of the reply. */
  aiFirstToken: number | null;
  /** First reply sentence: TTS request until its clip arrived. */
  tts: number | null;
  /** End of your speech to the first reply sound. */
  firstSound: number | null;
  /** First sound minus the silence wait: what the pipeline itself cost. */
  afterEndpoint: number | null;
  /** First voice clip fully received until the sound started (decode + start). */
  play: number | null;
  sttPath: SttPath | null;
  lateCue: boolean;
  /** TTS request until the server answered (headers in): the round trip before any audio. */
  ttsServerAnswer: number | null;
  ttsPath: TtsPlayPath | null;
  firstOfSession: boolean;
};

/** The last `limit` turns that got a first sound, oldest first, one row each. */
export function turnTable(turns: readonly VoiceTurn[], limit = PANEL_TURNS): TurnRow[] {
  const done = turns.filter((t) => durationsOf(t)[TOTAL_ID] !== undefined).slice(-limit);
  return done.map((t) => {
    const d = durationsOf(t);
    const total = d[TOTAL_ID] ?? null;
    const endpoint = d.endpointing ?? null;
    return {
      n: t.n,
      kind: t.kind,
      endpoint,
      stt: d.stt_wait ?? null,
      aiFirstToken: d.ai_first_token ?? null,
      tts: d.tts_clip ?? null,
      firstSound: total,
      afterEndpoint: total !== null && endpoint !== null ? Math.max(0, total - endpoint) : total,
      play: d.to_sound ?? null,
      sttPath: t.sttPath ?? null,
      lateCue: t.lateCue === true,
      ttsServerAnswer: d.tts_ttfb ?? null,
      ttsPath: t.ttsPath ?? null,
      firstOfSession: t.firstOfSession,
    };
  });
}

/**
 * How many turns this visit had, and how they went. Counts only (no audio, no words), so the
 * owner can tell a median of five good turns from five good ones out of twelve attempts.
 */
export type TurnCounts = {
  /** Turns started (the ring keeps the latest 20). */
  total: number;
  /** Turns that reached a first reply sound. */
  withSound: number;
  /** Turns that never produced a first sound (refused, silent, failed or abandoned). */
  noSound: number;
  byKind: Record<TurnKind, number>;
  /** Turns whose words came from the on-device recogniser / the network call. */
  nativeStt: number;
  networkStt: number;
  /** Turns during which the "one moment" cue was spoken. */
  lateCue: number;
};

export function turnCounts(turns: readonly VoiceTurn[]): TurnCounts {
  const out: TurnCounts = {
    total: turns.length,
    withSound: 0,
    noSound: 0,
    byKind: { tap: 0, hands_free: 0, typed: 0 },
    nativeStt: 0,
    networkStt: 0,
    lateCue: 0,
  };
  for (const t of turns) {
    if (t.marks.playback_start !== undefined) out.withSound++;
    else out.noSound++;
    out.byKind[t.kind]++;
    if (t.sttPath === "native") out.nativeStt++;
    else if (t.sttPath === "network") out.networkStt++;
    if (t.lateCue) out.lateCue++;
  }
  return out;
}

/** Median time to first sound per turn kind (tap vs hands-free), over the same window as the table. */
export function medianByKind(
  turns: readonly VoiceTurn[],
  limit = PANEL_TURNS,
): Partial<Record<TurnKind, { n: number; median: number }>> {
  const per: Partial<Record<TurnKind, number[]>> = {};
  for (const r of turnTable(turns, limit)) {
    if (r.firstSound !== null) (per[r.kind] ??= []).push(r.firstSound);
  }
  const out: Partial<Record<TurnKind, { n: number; median: number }>> = {};
  for (const k of Object.keys(per) as TurnKind[]) {
    out[k] = { n: per[k]!.length, median: medianOf(per[k]!) as number };
  }
  return out;
}

export type LatencySummary = {
  /** Turns summarised (completed, at most `limit`). */
  n: number;
  median: number | null;
  worst: number | null;
  /** Median / worst of the pipeline alone (silence wait removed). */
  medianAfterEndpoint: number | null;
  worstAfterEndpoint: number | null;
  /** Median at or under the target; null before any completed turn. */
  withinTarget: boolean | null;
  targetMs: number;
};

/** Median and worst time to first sound over the last `limit` completed turns. */
export function latencySummary(
  turns: readonly VoiceTurn[],
  limit = PANEL_TURNS,
  targetMs = FIRST_SOUND_TARGET_MS,
): LatencySummary {
  const rows = turnTable(turns, limit);
  const total = rows.flatMap((r) => (r.firstSound === null ? [] : [r.firstSound]));
  const after = rows.flatMap((r) => (r.afterEndpoint === null ? [] : [r.afterEndpoint]));
  const median = medianOf(total);
  return {
    n: rows.length,
    median,
    worst: worstOf(total),
    medianAfterEndpoint: medianOf(after),
    worstAfterEndpoint: worstOf(after),
    withinTarget: median === null ? null : median <= targetMs,
    targetMs,
  };
}

// ── Owner acceptance: "2–3 s from finishing speaking to hearing the reply" ─────────────────────
/** Consecutive warm hands-free turns the verdict needs. */
export const PASS_TURNS = 10;
/** The median of those turns must be at or under this (ms). */
export const PASS_MEDIAN_MS = 3000;
/** ... and so must their 90th percentile (ms). */
export const PASS_P90_MS = 4000;

export type PassStatus = "pass" | "fail" | "collecting";

export type PassResult = {
  status: PassStatus;
  /** Turns in the window (at most PASS_TURNS). */
  n: number;
  needed: number;
  median: number | null;
  p90: number | null;
  worst: number | null;
  /** Turns in the window during which the spoken "one moment" cue played: each one is a FAIL. */
  lateCues: number;
  /** Turns in the window that never produced a reply sound (a later turn followed them): each one is a FAIL. */
  noSound: number;
  reasons: string[];
  /** One line for the panel. */
  line: string;
};

/**
 * PASS = the latest PASS_TURNS consecutive WARM HANDS-FREE turns have a median time to first sound
 * of at most PASS_MEDIAN_MS, a p90 of at most PASS_P90_MS, no turn with the late cue and no turn
 * without a reply sound. Excluded from the window: the first turn of the page session (cold
 * connections and caches), tap and typed turns (a tap or typed turn also ENDS the run: the
 * window is consecutive hands-free turns), and the newest turn while it has no sound yet (it may
 * still be in progress). A late-cue turn is a failure however fast its sound was.
 */
export function evaluatePass(
  turns: readonly VoiceTurn[],
  limit = PASS_TURNS,
  medianMs = PASS_MEDIAN_MS,
  p90Ms = PASS_P90_MS,
): PassResult {
  const window: VoiceTurn[] = [];
  for (let i = turns.length - 1; i >= 0 && window.length < limit; i--) {
    const t = turns[i];
    const inProgress = i === turns.length - 1 && t.marks.playback_start === undefined;
    if (inProgress) continue;
    if (t.firstOfSession) break; // cold start: not part of any run
    if (t.kind !== "hands_free") break; // the run is consecutive hands-free turns
    window.push(t);
  }
  window.reverse();
  const totals = window.flatMap((t) => {
    const v = durationsOf(t)[TOTAL_ID];
    return v === undefined ? [] : [v];
  });
  const lateCues = window.filter((t) => t.lateCue === true).length;
  const noSound = window.filter((t) => t.marks.playback_start === undefined).length;
  const median = medianOf(totals);
  const p90 = percentile(totals, 90);
  const worst = worstOf(totals);
  const reasons: string[] = [];
  if (lateCues > 0) reasons.push(`${lateCues} turn${lateCues === 1 ? "" : "s"} with the "one moment" cue`);
  if (noSound > 0) reasons.push(`${noSound} turn${noSound === 1 ? "" : "s"} with no reply sound`);
  const enough = window.length >= limit;
  if (enough && median !== null && median > medianMs)
    reasons.push(`median ${sec(median)} is over ${sec(medianMs)}`);
  if (enough && p90 !== null && p90 > p90Ms) reasons.push(`p90 ${sec(p90)} is over ${sec(p90Ms)}`);
  const status: PassStatus =
    reasons.length > 0 ? "fail" : enough ? "pass" : "collecting";
  const line =
    status === "collecting"
      ? `Not enough yet: ${window.length} of ${limit} warm hands-free turns in a row.`
      : `${status === "pass" ? "PASS" : "FAIL"} over ${window.length} warm hands-free turns: median ${
          median === null ? "—" : sec(median)
        }, p90 ${p90 === null ? "—" : sec(p90)}, late cues ${lateCues}${
          reasons.length ? `. ${reasons.join("; ")}.` : "."
        }`;
  return { status, n: window.length, needed: limit, median, p90, worst, lateCues, noSound, reasons, line };
}

export type TimingStore = {
  /** Starts a new turn at `at` (the end of the user's speech). Closes any open one. */
  beginTurn(kind: TurnKind, at?: number): void;
  /** Records a mark on the open turn (first occurrence wins). Ignored when no turn is open. */
  mark(name: VoiceMark, at?: number): void;
  /** Sets facts about the open turn (kind, how the recording ended). */
  annotate(info: {
    kind?: TurnKind;
    endReason?: EndReason;
    sttPath?: SttPath;
    lateCue?: boolean;
    ttsPath?: TtsPlayPath;
    outputLatencyMs?: number;
  }): void;
  /**
   * The /api/ai request is leaving. Joins the open spoken turn; starts a typed
   * turn when none is open (or always, with `fresh`: a message typed by hand).
   */
  markAiRequest(at?: number, fresh?: boolean): void;
  /** Page-level playback counters (not per turn: a gap can happen after the turn's first sound). */
  noteTts(kind: "streamed" | "wholeClip" | "gap"): void;
  ttsCounters(): { streamed: number; wholeClip: number; gaps: number };
  turns(): readonly VoiceTurn[];
  current(): VoiceTurn | null;
  clear(): void;
  subscribe(fn: () => void): () => void;
  /** Changes on every update (for useSyncExternalStore). */
  version(): number;
};

export type TimingOptions = {
  now?: () => number;
  capacity?: number;
  /** A turn with no sound after this long is abandoned. */
  staleMs?: number;
};

export function createTimingStore(opts: TimingOptions = {}): TimingStore {
  const now =
    opts.now ?? (() => (typeof performance !== "undefined" ? performance.now() : Date.now()));
  const capacity = Math.max(1, opts.capacity ?? 20);
  const staleMs = opts.staleMs ?? 90_000;
  const ring: VoiceTurn[] = [];
  const listeners = new Set<() => void>();
  let open: VoiceTurn | null = null;
  // The turn whose first sound already started: it still accepts `ai_done`
  // (the reply usually keeps streaming while the first sentence is spoken).
  let closed: VoiceTurn | null = null;
  let count = 0;
  let ver = 0;
  const counters = { streamed: 0, wholeClip: 0, gaps: 0 };

  const bump = () => {
    ver++;
    for (const l of [...listeners]) {
      try {
        l();
      } catch {
        /* a broken listener must not break voice */
      }
    }
  };

  const openFresh = (): VoiceTurn | null => {
    if (!open) return null;
    const t = open.marks.speech_end ?? open.marks.ai_request_start ?? open.marks.stt_request_start;
    if (t !== undefined && now() - t > staleMs) {
      open = null;
      return null;
    }
    return open;
  };

  const startTurn = (kind: TurnKind, anchor: VoiceMark, at: number) => {
    count += 1;
    const turn: VoiceTurn = {
      n: count,
      kind,
      firstOfSession: count === 1,
      endReason: null,
      marks: { [anchor]: at },
    };
    ring.push(turn);
    while (ring.length > capacity) ring.shift();
    open = turn;
    closed = null;
  };

  return {
    beginTurn(kind, at) {
      startTurn(kind, "speech_end", at ?? now());
      bump();
    },
    mark(name, at) {
      let t = openFresh();
      if (!t && name === "ai_done" && closed && ring.includes(closed)) t = closed;
      if (!t) return;
      if (t.marks[name] !== undefined) return;
      // Speech that is not the reply to this turn (a greeting, a replay, a canned
      // line) must not be timed as its answer: sound marks need the reply's first word.
      if (SOUND_MARKS.has(name) && t.marks.ai_first_token === undefined) return;
      t.marks[name] = at ?? now();
      // The turn is complete once the first sound started.
      if (name === "playback_start") {
        closed = open;
        open = null;
      }
      bump();
    },
    annotate(info) {
      const t = openFresh();
      if (!t) return;
      if (info.kind) t.kind = info.kind;
      if (info.endReason) t.endReason = info.endReason;
      if (info.sttPath) t.sttPath = info.sttPath;
      if (info.lateCue) t.lateCue = true;
      // Facts about the REPLY audio: only for the reply to this turn (its first word is in), first one wins.
      if (t.marks.ai_first_token !== undefined) {
        if (info.ttsPath && t.ttsPath === undefined) t.ttsPath = info.ttsPath;
        if (
          typeof info.outputLatencyMs === "number" &&
          Number.isFinite(info.outputLatencyMs) &&
          t.outputLatencyMs === undefined
        ) {
          t.outputLatencyMs = Math.round(info.outputLatencyMs);
        }
      }
      bump();
    },
    markAiRequest(at, fresh) {
      const t = fresh ? null : openFresh();
      if (t) {
        if (t.marks.ai_request_start === undefined) {
          t.marks.ai_request_start = at ?? now();
          bump();
        }
        return;
      }
      startTurn("typed", "ai_request_start", at ?? now());
      bump();
    },
    noteTts(kind) {
      if (kind === "streamed") counters.streamed++;
      else if (kind === "wholeClip") counters.wholeClip++;
      else counters.gaps++;
      bump();
    },
    ttsCounters: () => ({ ...counters }),
    turns: () => ring,
    current: () => openFresh(),
    clear() {
      counters.streamed = counters.wholeClip = counters.gaps = 0;
      ring.length = 0;
      open = null;
      closed = null;
      count = 0;
      bump();
    },
    subscribe(fn) {
      listeners.add(fn);
      return () => {
        listeners.delete(fn);
      };
    },
    version: () => ver,
  };
}

/** The page-wide store the Companion marks into. */
export const voiceTiming: TimingStore = createTimingStore();

// Server durations are nested within the phone measurements. Never subtract
// server timestamps from the phone clock or retain arbitrary header contents.
export function captureServerTiming(
  stage: "stt" | "ai" | "tts",
  headers: Headers,
  store = voiceTiming,
) {
  const turn = store.current();
  const raw = headers?.get?.("Server-Timing");
  if (!turn || !raw) return;
  const duration = (key: string) => {
    const value = raw.split(",").map(v => v.trim()).find(v => v.startsWith(key + ";dur="));
    if (!value || !/;dur=[0-9]{1,6}$/.test(value)) return undefined;
    return Number(value.split("=")[1]);
  };
  const prepare = duration("prepare"), upstream = duration("upstream");
  if (prepare === undefined || upstream === undefined) return;
  (turn.server ??= {})[stage] = { prepare, upstream, usage: duration("usage") };
}

/** Shorthand used from the recorder, the page and the speech pipeline. */
export function markVoice(name: VoiceMark, at?: number): void {
  try {
    voiceTiming.mark(name, at);
  } catch {
    /* timing must never affect voice */
  }
}

export type ReadoutRow = {
  id: StageId | typeof TOTAL_ID;
  label: string;
  last: number | null;
  p50: number | null;
  p90: number | null;
  p95: number | null;
  n: number;
};

/** The rows of the debug readout: last turn, p50 and p95 per stage. */
export function readoutRows(turns: readonly VoiceTurn[]): ReadoutRow[] {
  const lastTurn = turns.length ? turns[turns.length - 1] : null;
  const lastD = lastTurn ? durationsOf(lastTurn) : {};
  const st = statsOf(turns);
  const ids: { id: StageId | typeof TOTAL_ID; label: string }[] = [
    ...STAGES.map((s) => ({ id: s.id as StageId, label: s.label })),
    { id: TOTAL_ID, label: "Time to first sound" },
  ];
  return ids.map(({ id, label }) => ({
    id,
    label,
    last: lastD[id] ?? null,
    p50: st[id]?.p50 ?? null,
    p90: st[id]?.p90 ?? null,
    p95: st[id]?.p95 ?? null,
    n: st[id]?.n ?? 0,
  }));
}
