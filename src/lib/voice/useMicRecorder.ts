import { useCallback, useEffect, useRef, useState } from "react";
import { encodeWav } from "./wav-encoder";
import { ENDPOINT_DEFAULTS, Endpointer, trimToSpeech, type EndReason } from "./endpointing";
import { voiceTiming } from "../companion/voice-timing";
import { getSharedAudioContext } from "./shared-audio-context";
import { describeError, micDiag } from "./mic-diagnostics";

export type MicState = "idle" | "requesting" | "listening" | "encoding" | "denied" | "error";

/** Longest start() waits for a suspended / interrupted AudioContext to resume. */
export const RESUME_TIMEOUT_MS = 2000;
/**
 * Longest start() waits for the FIRST audio frame after the graph is connected. A recorder
 * that never receives a frame is not "listening": it fails with MIC_NO_AUDIO_MESSAGE.
 */
export const FIRST_FRAME_TIMEOUT_MS = 3000;
const defaultNow = () => performance.now();
export const MIC_START_FAILED_MESSAGE = "Couldn't start the microphone. Tap to try again.";
/** The phone paused page audio (a call, Siri, another app) and would not resume it. */
export const MIC_AUDIO_PAUSED_MESSAGE =
  "Your phone has paused audio for this page (a call or another app may be using it). Tap to try again.";
/** The microphone opened but no sound samples arrived. */
export const MIC_NO_AUDIO_MESSAGE = "The microphone opened but no sound is coming in. Tap to try again.";

/** Why the last start() failed (for the hands-free loop and the debug panel). */
export type MicFailure = "context_not_running" | "no_frames" | "permission" | "other";

/**
 * Passed to the stop callback: whether any voice was heard while recording, and
 * why the recording ended ("manual" = the user tapped stop).
 */
export type MicStopMeta = {
  heardVoice: boolean;
  reason?: EndReason | "manual";
  /** Set only by on-device recognition (native-recognition.ts): the final transcript, and no audio. */
  localText?: string;
};

type Options = {
  /** Upper bound of the quiet window that ends a recording (the window itself adapts, see endpointing.ts). */
  silenceMs?: number;
  silenceThreshold?: number;
  noSpeechMs?: number;
  maxMs?: number;
  /** Monotonic clock in ms (tests). */
  now?: () => number;
  /**
   * Record this recorder's turns in the shared voice timing store (the Companion
   * readout). Off by default: other voice surfaces (pilot, sleep voice command) must
   * not appear in the Companion's numbers.
   */
  timing?: boolean;
  /**
   * Early transcription: the wait that decides whether the user has finished (1.5 s or more) and
   * the transcription used to run one after the other. `start` gets the recording once
   * EARLY_QUIET_MS of that wait has passed; it is byte for byte the recording that is delivered at
   * the end if no more speech follows (the trimmed upload keeps only 0.5 s after the last word).
   * `drop` says that speech went on (or the capture was thrown away): forget it. At most one per
   * recording, so a speaker who pauses costs at most one extra transcription.
   */
  early?: { start: (blob: Blob) => void; drop: () => void };
};

/** Quiet time after the last word before the early transcription; more than the kept tail (0.5 s). */
export const EARLY_QUIET_MS = 600;

/**
 * Persistent Web Audio mic capture → WAV blob.
 *
 * Permission model: the MediaStream and AudioContext are acquired once and
 * reused across every conversation turn for the lifetime of the hook. We
 * never call `track.stop()` between turns — instead the track is muted
 * (`enabled = false`) and the ScriptProcessor is disconnected, so the
 * browser does not re-prompt and the OS mic indicator does not re-arm
 * every conversation.
 *
 * Full teardown (`release()`) happens on hook unmount or on explicit user
 * "Release microphone" action. On page hide we also disconnect the audio
 * graph but keep the track alive so returning to the tab is instant.
 */
export function useMicRecorder(opts: Options = {}) {
  const { silenceMs = 1400, silenceThreshold = 0.012, noSpeechMs = 8_000, maxMs = 30_000 } = opts;
  const nowFn = opts.now ?? defaultNow;
  const timing = opts.timing === true;
  const earlyRef = useRef(opts.early);
  earlyRef.current = opts.early;
  // "none" yet in this recording, "sent" (still the whole utterance), "spent" (speech went on).
  const earlyStateRef = useRef<"none" | "sent" | "spent">("none");
  const dropEarly = useCallback(() => {
    if (earlyStateRef.current !== "sent") return;
    earlyStateRef.current = "spent";
    earlyRef.current?.drop();
  }, []);
  const [state, setState] = useState<MicState>("idle");
  const [level, setLevel] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [reserved, setReserved] = useState(false);
  const stateRef = useRef<MicState>("idle");
  // Bumped by every start() and every cancel(): an async start() that finds its
  // token stale (cancelled while it awaited the mic / AudioContext) tears itself
  // down instead of opening a capture nobody wants any more.
  const genRef = useRef(0);
  // stop() of a start that is still "requesting" (waiting for the first audio frame) must abort it; cancel() is defined after stop().
  const cancelRef = useRef<() => void>(() => {});
  // One getUserMedia at a time: a start that was cancelled during the permission
  // prompt and the next tap share it instead of opening two streams (a leaked live track).
  const inflightStreamRef = useRef<Promise<MediaStream> | null>(null);
  // Bumped by release(): a stream that arrives after a release is stopped, not kept.
  const epochRef = useRef(0);

  const streamRef = useRef<MediaStream | null>(null);
  const ctxRef = useRef<AudioContext | null>(null);
  const procRef = useRef<ScriptProcessorNode | null>(null);
  const srcRef = useRef<MediaStreamAudioSourceNode | null>(null);
  const chunksRef = useRef<Float32Array[]>([]);
  // Parallel to chunksRef: was that block voiced (used to trim silence before upload).
  const voicedRef = useRef<boolean[]>([]);
  const lastVoiceRef = useRef<number | null>(null);
  const hasVoiceRef = useRef(false);
  const onStopRef = useRef<((blob: Blob | null, meta: MicStopMeta) => void) | null>(null);
  // Why the last start() failed; null after a successful one.
  const failureRef = useRef<MicFailure | null>(null);
  // Ends a start() that is still waiting for its first audio frame (cancel / release).
  const abortWaitRef = useRef<(() => void) | null>(null);

  const setMicState = useCallback((next: MicState) => {
    stateRef.current = next;
    setState(next);
  }, []);

  /** Disconnect the audio graph but KEEP the MediaStream and AudioContext. */
  const pauseGraph = useCallback(() => {
    try { procRef.current?.disconnect(); } catch { /* noop */ }
    try { srcRef.current?.disconnect(); } catch { /* noop */ }
    procRef.current = null;
    srcRef.current = null;
    // Mute the track so the OS mic indicator turns off between turns.
    try {
      streamRef.current?.getAudioTracks().forEach((t) => { t.enabled = false; });
    } catch { /* noop */ }
  }, []);

  /** Full release — stops tracks, closes context. Call on unmount/explicit release. */
  const release = useCallback(() => {
    genRef.current += 1;
    epochRef.current += 1;
    inflightStreamRef.current = null;
    pauseGraph();
    // An in-flight start() will find its token stale and give up, so the state it
    // left behind must be reset here or every later start() returns early.
    if (stateRef.current === "requesting" || stateRef.current === "listening") {
      dropEarly();
      onStopRef.current = null;
      chunksRef.current = [];
      voicedRef.current = [];
      setMicState("idle");
      setLevel(0);
    }
    abortWaitRef.current?.();
    try { streamRef.current?.getTracks().forEach((t) => t.stop()); } catch { /* noop */ }
    // The AudioContext is shared with reply playback (shared-audio-context.ts): closing it here
    // would silence every later reply. Only this recorder's reference is dropped.
    streamRef.current = null;
    ctxRef.current = null;
    setReserved(false);
  }, [pauseGraph, setMicState, dropEarly]);

  useEffect(() => () => release(), [release]);

  const finalize = useCallback((): Blob | null => {
    const ctx = ctxRef.current;
    const rate = ctx?.sampleRate ?? 48000;
    const all = chunksRef.current;
    const flags = voicedRef.current;
    chunksRef.current = [];
    voicedRef.current = [];
    pauseGraph();
    if (!all.length) {
      micDiag.update({ blobBytes: 0 });
      return null;
    }
    // Silence before the first and after the last word is not uploaded.
    const blob = encodeWav(trimToSpeech(all, flags, rate), rate, 16000);
    micDiag.update({ blobBytes: blob.size });
    return blob.size > 2048 ? blob : null;
  }, [pauseGraph]);

  /** Timing marks for a recording that ended with speech (numbers only, see voice-timing.ts). */
  const noteStop = useCallback(
    (reason: EndReason | "manual", speechEndAt: number, stoppedAt: number) => {
      if (!timing || !hasVoiceRef.current) return;
      voiceTiming.beginTurn("tap", speechEndAt);
      voiceTiming.annotate({ endReason: reason });
      voiceTiming.mark("recorder_stopped", Math.max(speechEndAt, stoppedAt));
    },
    [timing],
  );

  const stop = useCallback(async (): Promise<Blob | null> => {
    if (stateRef.current === "requesting") {
      // The user tapped stop before any sound arrived: abort the pending start so it cannot begin recording (and run a command) afterwards.
      cancelRef.current();
      return null;
    }
    if (stateRef.current !== "listening") return null;
    setMicState("encoding");
    const tapAt = nowFn();
    const blob = finalize();
    noteStop("manual", lastVoiceRef.current ?? tapAt, nowFn());
    setMicState("idle");
    setLevel(0);
    const cb = onStopRef.current;
    onStopRef.current = null;
    if (cb) cb(blob, { heardVoice: hasVoiceRef.current, reason: "manual" });
    return blob;
  }, [finalize, setMicState, noteStop, nowFn]);

  /**
   * Stop recording, or abort a start that is still "requesting", and throw the
   * audio away (no callback). Keeps the stream alive.
   */
  const cancel = useCallback(() => {
    if (stateRef.current !== "listening" && stateRef.current !== "requesting") return;
    genRef.current += 1;
    dropEarly();
    onStopRef.current = null;
    chunksRef.current = [];
    voicedRef.current = [];
    abortWaitRef.current?.();
    pauseGraph();
    setMicState("idle");
    setLevel(0);
  }, [pauseGraph, setMicState, dropEarly]);
  cancelRef.current = cancel;

  /** Current state, readable straight after `await start()` (before React re-renders). */
  const getState = useCallback((): MicState => stateRef.current, []);

  /** Acquire the mic once; later calls reuse the live stream (or the request in flight). */
  const ensureStream = useCallback((): Promise<MediaStream> => {
    if (streamRef.current && streamRef.current.getAudioTracks().some((t) => t.readyState === "live")) {
      streamRef.current.getAudioTracks().forEach((t) => { t.enabled = true; });
      return Promise.resolve(streamRef.current);
    }
    if (inflightStreamRef.current) return inflightStreamRef.current;
    // Called synchronously from the tap: acquireStream runs up to its first await right here.
    const p = acquireStream().finally(() => {
      if (inflightStreamRef.current === p) inflightStreamRef.current = null;
    });
    inflightStreamRef.current = p;
    return p;
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const acquireStream = async (): Promise<MediaStream> => {
    const epoch = epochRef.current;
    // iOS Safari (including PWA / Home Screen) requires getUserMedia to be
    // invoked synchronously inside the tap gesture. Any prior `await` — even
    // an innocuous `navigator.permissions.query` — can consume the gesture
    // and cause getUserMedia to silently open a muted / non-functional track
    // on the first tap. So on Safari/iOS we skip the pre-check entirely and
    // call getUserMedia first; NotAllowedError is handled by the caller.
    const ua = typeof navigator !== "undefined" ? navigator.userAgent : "";
    const isAppleWebKit = /iP(hone|ad|od)/.test(ua) || (/Safari/.test(ua) && !/Chrome|CriOS|Android/.test(ua));
    if (!isAppleWebKit) {
      try {
        const permsApi = (navigator as Navigator & {
          permissions?: { query: (d: PermissionDescriptor) => Promise<PermissionStatus> };
        }).permissions;
        if (permsApi?.query) {
          const status = await permsApi
            .query({ name: "microphone" as PermissionName })
            .catch(() => null);
          if (status?.state === "denied") {
            setError("Microphone access is blocked in browser settings.");
            setMicState("denied");
            throw new Error("mic_permission_denied");
          }
        }
      } catch (err) {
        if ((err as Error)?.message === "mic_permission_denied") throw err;
      }
    }
    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        },
      });
    } catch (err) {
      // Debug panel: the error NAME only (NotAllowedError, NotFoundError, ...), never the message.
      micDiag.update({ gumError: (err as { name?: string } | null)?.name || "Error" });
      throw err;
    }
    if (epoch !== epochRef.current) {
      // Released (unmount) while the prompt was open: do not keep a live track.
      stream.getTracks().forEach((t) => t.stop());
      throw new Error("mic_released");
    }
    streamRef.current = stream;
    setReserved(true);
    return stream;
  };


  /** Debug panel: the first audio track's readyState / muted / enabled (no labels, no ids). */
  const sampleTrack = (stream: MediaStream | null) => {
    if (!micDiag.isEnabled()) return;
    try {
      const t = stream?.getAudioTracks()[0] as (MediaStreamTrack & { muted?: boolean }) | undefined;
      if (!t) return;
      micDiag.update({
        trackReadyState: t.readyState ?? null,
        trackMuted: typeof t.muted === "boolean" ? t.muted : null,
        trackEnabled: typeof t.enabled === "boolean" ? t.enabled : null,
      });
    } catch { /* noop */ }
  };

  /** Stop the stream itself (not just mute it): the next start() asks the browser for a fresh one. */
  const dropStream = () => {
    pauseGraph();
    try { streamRef.current?.getTracks().forEach((t) => t.stop()); } catch { /* noop */ }
    streamRef.current = null;
    setReserved(false);
  };

  /**
   * The ONE shared AudioContext (also used for reply playback), created and asked to resume
   * SYNCHRONOUSLY: start() calls this inside the tap handler, before getUserMedia and before any
   * await, so iOS counts it as part of the user gesture. Returns the pending resume (never rejects).
   */
  const unlockContextSync = (): { ctx: AudioContext; resumed: Promise<void> | null } => {
    const ctx = getSharedAudioContext();
    if (!ctx) throw new Error("audio_context_unavailable");
    ctxRef.current = ctx;
    micDiag.update({ ctxBefore: ctx.state });
    return { ctx, resumed: (ctx.state as string) === "running" ? null : resumeQuietly(ctx) };
  };

  /** resume() that never rejects: the rejection text goes to the debug panel only. */
  const resumeQuietly = (c: AudioContext): Promise<void> => {
    try {
      return Promise.resolve(c.resume()).catch((e) => {
        micDiag.update({ resumeError: describeError(e) });
      });
    } catch (e) {
      micDiag.update({ resumeError: describeError(e) });
      return Promise.resolve();
    }
  };

  /**
   * Runs after the microphone stream was granted. iOS also uses "interrupted" (after a call, Siri
   * or backgrounding) and the permission prompt itself can suspend a context that was running a
   * moment ago; only "running" delivers audio. If the tap-time resume did not get there, resume
   * ONCE more now (bounded: iOS can leave resume() pending forever), then give up honestly.
   */
  const settleContext = async (c: AudioContext, tapResume: Promise<void> | null): Promise<AudioContext> => {
    if ((c.state as string) !== "running") {
      micDiag.update({ resumeRetried: tapResume !== null });
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        resumeQuietly(c),
        new Promise<void>((res) => {
          timer = setTimeout(res, RESUME_TIMEOUT_MS);
        }),
      ]);
      if (timer !== undefined) clearTimeout(timer);
    }
    micDiag.update({ ctxAfter: c.state });
    if ((c.state as string) !== "running") {
      failureRef.current = "context_not_running";
      throw new Error("audio_context_not_running");
    }
    return c;
  };

  /**
   * A start() that was cancelled gives up. It only touches the audio graph if no
   * newer start is opening or recording: the graph then belongs to that one.
   */
  const abandon = useCallback(() => {
    const st = stateRef.current;
    if (st !== "requesting" && st !== "listening" && st !== "encoding") pauseGraph();
  }, [pauseGraph]);

  const start = useCallback(
    async (onAutoStop?: (blob: Blob | null, meta: MicStopMeta) => void): Promise<void> => {
      if (stateRef.current === "listening" || stateRef.current === "requesting" || stateRef.current === "encoding") return;
      setError(null);
      setMicState("requesting");
      const gen = ++genRef.current;
      const tapAt = nowFn();
      failureRef.current = null;
      micDiag.beginCapture();
      try {
        // 1. INSIDE the tap, before any await: create + resume the shared AudioContext and ask for
        //    the microphone. Doing the context after the permission prompt (outside the gesture)
        //    made the first tap fail on iPhone.
        const unlocked = unlockContextSync();
        const streamP = ensureStream();
        const stream = await streamP;
        if (gen !== genRef.current) return abandon(); // cancelled while asking for the mic
        sampleTrack(stream);
        // 2. The permission prompt may have suspended the context: retry the resume once.
        const ctx = await settleContext(unlocked.ctx, unlocked.resumed);
        if (gen !== genRef.current) return abandon(); // cancelled while resuming audio

        const src = ctx.createMediaStreamSource(stream);
        srcRef.current = src;
        const proc = ctx.createScriptProcessor(4096, 1, 1);
        procRef.current = proc;

        chunksRef.current = [];
        voicedRef.current = [];
        dropEarly(); // one that nobody used must not answer for this recording
        earlyStateRef.current = "none";
        const ep = new Endpointer(
          {
            ...ENDPOINT_DEFAULTS,
            silenceMs,
            threshold: silenceThreshold,
            noSpeechMs,
            maxMs,
          },
          nowFn(),
        );
        lastVoiceRef.current = null;
        hasVoiceRef.current = false;
        onStopRef.current = onAutoStop ?? null;

        // 3. "listening" is claimed only when samples actually arrive.
        let gotFrame = false;
        let frameTimer: ReturnType<typeof setTimeout> | undefined;
        let settleFrame: (ok: boolean) => void = () => {};
        const firstFrame = new Promise<boolean>((res) => {
          settleFrame = res;
          frameTimer = setTimeout(() => res(false), FIRST_FRAME_TIMEOUT_MS);
        });
        abortWaitRef.current = () => settleFrame(false);

        proc.onaudioprocess = (e) => {
          // An already queued callback may arrive after stop or a new turn.
          if (procRef.current !== proc) return;
          const data = e.inputBuffer.getChannelData(0);
          const copy = new Float32Array(data.length);
          copy.set(data);
          chunksRef.current.push(copy);

          let sum = 0;
          for (let i = 0; i < copy.length; i++) sum += copy[i] * copy[i];
          const rms = Math.sqrt(sum / copy.length);
          micDiag.frame(rms, gotFrame ? null : nowFn() - tapAt);
          if (!gotFrame) {
            gotFrame = true;
            setMicState("listening");
            settleFrame(true);
          }
          setLevel(rms);

          const now = nowFn();
          const r = ep.push(rms, now, (copy.length / ctx.sampleRate) * 1000);
          if (r.voiced) lastVoiceRef.current = now;
          voicedRef.current.push(r.voiced);
          hasVoiceRef.current = ep.hasVoice;
          if (r.end) {
            // The user stopped talking at the last voiced block, not now.
            const speechEndAt = lastVoiceRef.current ?? now;
            const blob = finalize();
            noteStop(r.end, speechEndAt, nowFn());
            setMicState("idle");
            setLevel(0);
            const cb = onStopRef.current;
            onStopRef.current = null;
            if (cb) cb(blob, { heardVoice: hasVoiceRef.current, reason: r.end });
          } else if (r.voiced) {
            dropEarly();
          } else if (earlyRef.current && earlyStateRef.current === "none" && ep.hasVoice && ep.quietMs >= EARLY_QUIET_MS) {
            earlyStateRef.current = "sent";
            const rate = ctx.sampleRate;
            earlyRef.current.start(encodeWav(trimToSpeech(chunksRef.current, voicedRef.current, rate), rate, 16000));
          }
        };

        src.connect(proc);
        proc.connect(ctx.destination);
        const arrived = await firstFrame;
        if (frameTimer !== undefined) clearTimeout(frameTimer);
        if (abortWaitRef.current) abortWaitRef.current = null;
        if (gen !== genRef.current) return abandon(); // cancelled while waiting for sound
        if (!arrived) {
          // The graph runs but no samples flow (a muted / dead track, or an interrupted session).
          // Drop the stream so the next tap asks for a fresh one.
          failureRef.current = "no_frames";
          sampleTrack(stream);
          dropStream();
          throw new Error("no_audio_frames");
        }
      } catch (e) {
        if (gen !== genRef.current) return abandon(); // cancelled: cancel() already reset the state
        const name = e instanceof DOMException ? e.name : "";
        pauseGraph();
        if (
          name === "NotAllowedError" ||
          name === "SecurityError" ||
          (e instanceof Error && e.message === "mic_permission_denied")
        ) {
          failureRef.current = "permission";
          micDiag.update({ failure: "permission" });
          setMicState("denied");
          setError("Microphone permission denied.");
        } else {
          const why = (failureRef.current as MicFailure | null) ?? "other";
          failureRef.current = why;
          micDiag.update({ failure: why });
          setMicState("error");
          // Always a friendly sentence: raw codes ("audio_context_not_running", "mic_released")
          // and browser error strings are never shown to the user.
          setError(
            why === "context_not_running"
              ? MIC_AUDIO_PAUSED_MESSAGE
              : why === "no_frames"
                ? MIC_NO_AUDIO_MESSAGE
                : MIC_START_FAILED_MESSAGE,
          );
        }
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [silenceMs, silenceThreshold, noSpeechMs, maxMs, nowFn, finalize, noteStop, pauseGraph, abandon, ensureStream, setMicState],
  );

  /** Why the last start() failed (null when it worked). Readable straight after `await start()`. */
  const getFailure = useCallback((): MicFailure | null => failureRef.current, []);

  return { state, level, error, reserved, start, stop, cancel, getState, getFailure, release };
}
