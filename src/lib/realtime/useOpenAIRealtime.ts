/**
 * useOpenAIRealtime — hidden beta client hook.
 *
 * Connects the browser directly to OpenAI Realtime over WebRTC using an
 * ephemeral client_secret minted server-side. No LiveKit, no external worker.
 *
 * - Publishes the microphone track.
 * - Attaches the assistant's remote audio track to a hidden <audio>.
 * - Parses the `oai-events` data channel to drive status
 *   (listening | thinking | speaking) and per-turn latency metrics.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { useServerFn } from "@tanstack/react-start";
import { mintRealtimeSession } from "@/lib/realtime/openai.functions";
import {
  ensureAIConsent,
  getAIConsentState,
  isAIConsentError,
  subscribeAIConsent,
} from "@/lib/ai/consent-client";
import { recordTrialVoiceUsage } from "@/lib/realtime/trial-usage.functions";
import { reportRealtimeSession } from "@/lib/realtime/session-report.functions";
import { getStripeEnvironment, isPaymentsConfigured } from "@/lib/stripe";
import { TRIAL_VOICE_HEARTBEAT_MS } from "@/lib/trial-limits";
import { DAILY_LIMIT_MESSAGE } from "@/lib/ai/refusal";

export type TrialSnapshot = {
  isTrial: boolean;
  remainingSeconds: number;
  capSeconds: number;
  limitReached: boolean;
};

/** Shown when live (always-on) voice is off; tap-to-talk still works. */
export const LIVE_VOICE_OFF_MESSAGE =
  "Live voice is off right now. Tap the mic to talk, then tap it again to send.";
const VOICE_OFF_KEY = "restpilot:live-voice-off";
function readVoiceOff(): boolean {
  try {
    return typeof sessionStorage !== "undefined" && sessionStorage.getItem(VOICE_OFF_KEY) === "1";
  } catch {
    return false;
  }
}

export type RealtimeStatus =
  | "idle"
  | "connecting"
  | "listening"
  | "thinking"
  | "speaking"
  | "reconnecting"
  | "disconnected"
  | "error";

export type RealtimeMetrics = {
  connectMs: number | null;
  firstAudioMs: number | null;
  lastTurnMs: number | null;
  tokenFetchMs: number | null;
  pcConnectedMs: number | null;
  /** performance.now() when the user's turn ended (speech_stopped). */
  lastTurnEndAt: number | null;
  /** performance.now() when the first assistant audio frame for that turn arrived. */
  lastFirstReplyAudioAt: number | null;
  /** lastFirstReplyAudioAt - lastTurnEndAt, in ms. The number you actually feel. */
  lastReplyLatencyMs: number | null;
  /** Rolling count of completed turns since connect. */
  turnCount: number;
};

export type RealtimeTranscriptEvent = {
  id: string;
  from: "user" | "assistant";
  text: string;
  final: boolean;
  at: number;
};

export type RealtimeDebugEvent = {
  at: number; // Date.now()
  kind: "response.done" | "error" | "datachannel-close" | "ice";
  status?: string;
  statusType?: string;
  statusReason?: string;
  outputTokens?: number;
  message?: string;
};

const OPENAI_REALTIME_CALLS_URL = "https://api.openai.com/v1/realtime/calls";

export function useOpenAIRealtime() {
  const mint = useServerFn(mintRealtimeSession);
  const recordUsage = useServerFn(recordTrialVoiceUsage);
  const reportSession = useServerFn(reportRealtimeSession);
  // Server-issued voice session (cost cap): id, hard deadline timer, start.
  const rtSessionIdRef = useRef<string | null>(null);
  const rtDeadlineTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const rtStartedAtRef = useRef<number | null>(null);
  const endRef = useRef<(reason: string) => void>(() => {});
  const pcRef = useRef<RTCPeerConnection | null>(null);
  const dcRef = useRef<RTCDataChannel | null>(null);
  const micStreamRef = useRef<MediaStream | null>(null);
  const remoteAudioRef = useRef<HTMLAudioElement | null>(null);
  const connectStartRef = useRef<number | null>(null);
  const turnStartRef = useRef<number | null>(null);
  const turnEndAtRef = useRef<number | null>(null);
  const awaitingFirstReplyAudioRef = useRef<boolean>(false);

  // Trial voice usage bookkeeping.
  const sessionStartAtRef = useRef<number | null>(null);
  const lastFlushAtRef = useRef<number | null>(null);
  const heartbeatIdRef = useRef<ReturnType<typeof setInterval> | null>(null);

  const [status, setStatus] = useState<RealtimeStatus>("idle");
  const [error, setError] = useState<string | null>(null);
  // True once the server refused to mint a live session because live voice is
  // switched off (spend kill switch). Callers fall back to tap-to-talk.
  const [voiceUnavailable, setVoiceUnavailable] = useState(readVoiceOff);
  const [muted, setMuted] = useState(false);
  const [transcript, setTranscript] = useState<RealtimeTranscriptEvent[]>([]);
  const [debugEvents, setDebugEvents] = useState<RealtimeDebugEvent[]>([]);
  const [trial, setTrial] = useState<TrialSnapshot | null>(null);
  const [metrics, setMetrics] = useState<RealtimeMetrics>({
    connectMs: null,
    firstAudioMs: null,
    lastTurnMs: null,
    tokenFetchMs: null,
    pcConnectedMs: null,
    lastTurnEndAt: null,
    lastFirstReplyAudioAt: null,
    lastReplyLatencyMs: null,
    turnCount: 0,
  });

  const flushUsage = useCallback(async () => {
    if (!isPaymentsConfigured()) return;
    const now = performance.now();
    const last = lastFlushAtRef.current ?? sessionStartAtRef.current;
    if (last == null) return;
    const seconds = Math.max(0, Math.floor((now - last) / 1000));
    if (seconds < 1) return;
    lastFlushAtRef.current = now;
    try {
      const env = getStripeEnvironment();
      const state = await recordUsage({ data: { seconds, environment: env } });
      if (state.isTrial) {
        setTrial({
          isTrial: true,
          remainingSeconds: state.remainingSeconds,
          capSeconds: state.capSeconds,
          limitReached: state.limitReached,
        });
      }
    } catch {
      /* best-effort */
    }
  }, [recordUsage]);

  const teardown = useCallback(async () => {
    if (heartbeatIdRef.current) {
      clearInterval(heartbeatIdRef.current);
      heartbeatIdRef.current = null;
    }
    if (rtDeadlineTimerRef.current) {
      clearTimeout(rtDeadlineTimerRef.current);
      rtDeadlineTimerRef.current = null;
    }
    // Tell the server the session is over (refunds part of the unused debit
    // and frees the one-active-session slot). Best effort.
    if (rtSessionIdRef.current) {
      const sid = rtSessionIdRef.current;
      const startedAt = rtStartedAtRef.current ?? performance.now();
      rtSessionIdRef.current = null;
      rtStartedAtRef.current = null;
      try {
        await reportSession({
          data: {
            sessionId: sid,
            elapsedSeconds: Math.max(0, Math.floor((performance.now() - startedAt) / 1000)),
            final: true,
          },
        });
      } catch {
        /* best-effort */
      }
    }
    // Flush any remaining seconds before we forget the session start.
    if (sessionStartAtRef.current != null) {
      await flushUsage();
    }
    try {
      dcRef.current?.close();
    } catch {
      /* noop */
    }
    dcRef.current = null;
    try {
      pcRef.current?.getSenders().forEach((s) => s.track?.stop());
      pcRef.current?.close();
    } catch {
      /* noop */
    }
    pcRef.current = null;
    micStreamRef.current?.getTracks().forEach((t) => t.stop());
    micStreamRef.current = null;
    if (remoteAudioRef.current) remoteAudioRef.current.srcObject = null;
    connectStartRef.current = null;
    turnStartRef.current = null;
    turnEndAtRef.current = null;
    awaitingFirstReplyAudioRef.current = false;
    sessionStartAtRef.current = null;
    lastFlushAtRef.current = null;
  }, [flushUsage, reportSession]);

  const handleEvent = useCallback((raw: string) => {
    let evt: { type?: string; transcript?: string; delta?: string } & Record<string, unknown>;
    try {
      evt = JSON.parse(raw);
    } catch {
      return;
    }
    const type = evt.type ?? "";

    // Turn-taking + latency signals.
    if (type === "input_audio_buffer.speech_started") {
      setStatus("listening");
      turnStartRef.current = performance.now();
    } else if (type === "input_audio_buffer.speech_stopped") {
      const now = performance.now();
      turnEndAtRef.current = now;
      awaitingFirstReplyAudioRef.current = true;
      console.info("[realtime] turn-end", { turnEndAt: now });
      setStatus("thinking");
    } else if (type === "response.created") {
      if (turnStartRef.current == null) turnStartRef.current = performance.now();
      // If server VAD didn't emit speech_stopped (e.g. text-triggered response),
      // treat response.created as the turn-end boundary so latency is still measured.
      if (turnEndAtRef.current == null) {
        turnEndAtRef.current = performance.now();
        awaitingFirstReplyAudioRef.current = true;
      }
      setStatus("thinking");
    } else if (type === "response.output_audio.delta" || type === "response.audio.delta") {
      const now = performance.now();
      setStatus("speaking");
      const capturedFirstReply = awaitingFirstReplyAudioRef.current;
      const turnEndAt = turnEndAtRef.current;
      if (capturedFirstReply) {
        awaitingFirstReplyAudioRef.current = false;
        const latency = turnEndAt != null ? now - turnEndAt : null;
        console.info("[realtime] first-reply-audio", {
          firstReplyAudioAt: now,
          turnEndAt,
          replyLatencyMs: latency != null ? Math.round(latency) : null,
        });
      }
      setMetrics((m) => {
        const next: RealtimeMetrics = { ...m };
        if (m.firstAudioMs == null && connectStartRef.current != null) {
          next.firstAudioMs = now - connectStartRef.current;
          console.info("[realtime] first-remote-audio-frame", {
            at: now,
            firstAudioMs: Math.round(next.firstAudioMs),
          });
        }
        if (capturedFirstReply) {
          next.lastFirstReplyAudioAt = now;
          next.lastTurnEndAt = turnEndAt;
          next.lastReplyLatencyMs = turnEndAt != null ? now - turnEndAt : null;
          next.turnCount = m.turnCount + 1;
        }
        if (turnStartRef.current != null && m.lastTurnMs !== now - turnStartRef.current) {
          next.lastTurnMs = now - turnStartRef.current;
          turnStartRef.current = null;
        }
        return next;
      });
    } else if (type === "response.done" || type === "response.completed") {
      const response = (evt as { response?: Record<string, unknown> }).response;
      const status = response?.status;
      const statusDetails = response?.status_details as
        | { type?: string; reason?: string; error?: unknown }
        | undefined;
      const usage = response?.usage as
        | { output_tokens?: number; total_tokens?: number }
        | undefined;
      console.info("[realtime] response.done", {
        at: performance.now(),
        status,
        statusType: statusDetails?.type,
        statusReason: statusDetails?.reason,
        statusError: statusDetails?.error,
        outputTokens: usage?.output_tokens,
        totalTokens: usage?.total_tokens,
        full: response,
      });
      setDebugEvents((prev) => [
        ...prev.slice(-9),
        {
          at: Date.now(),
          kind: "response.done",
          status: typeof status === "string" ? status : undefined,
          statusType: statusDetails?.type,
          statusReason: statusDetails?.reason,
          outputTokens: usage?.output_tokens,
        },
      ]);
      turnEndAtRef.current = null;
      awaitingFirstReplyAudioRef.current = false;
      setStatus("listening");
    } else if (type === "error" || type === "response.error") {
      console.error("[realtime] error-event", {
        at: performance.now(),
        type,
        event: evt,
      });
      const errObj = (evt as { error?: { message?: string } }).error;
      setDebugEvents((prev) => [
        ...prev.slice(-9),
        {
          at: Date.now(),
          kind: "error",
          message: errObj?.message ?? type,
        },
      ]);
    }

    // Transcript events (best-effort — OpenAI event names vary by model version).
    if (
      type === "conversation.item.input_audio_transcription.completed" &&
      typeof evt.transcript === "string"
    ) {
      setTranscript((prev) => [
        ...prev,
        {
          id: `${Date.now()}-u`,
          from: "user",
          text: evt.transcript!,
          final: true,
          at: Date.now(),
        },
      ]);
    } else if (
      (type === "response.output_audio_transcript.done" ||
        type === "response.audio_transcript.done") &&
      typeof evt.transcript === "string"
    ) {
      setTranscript((prev) => [
        ...prev,
        {
          id: `${Date.now()}-a`,
          from: "assistant",
          text: evt.transcript!,
          final: true,
          at: Date.now(),
        },
      ]);
    }
  }, []);

  const connect = useCallback(async () => {
    if (pcRef.current) return;
    // Explicit permission to share data with third-party AI (Guideline
    // 5.1.2(i)): ask before the microphone opens or a session is minted.
    if (!(await ensureAIConsent({ interactive: true }))) {
      setError("Voice needs your permission to use AI. Allow AI features to start a conversation.");
      setStatus("error");
      return;
    }
    setError(null);
    setStatus("connecting");
    setTranscript([]);
    setDebugEvents([]);
    setMetrics({
      connectMs: null,
      firstAudioMs: null,
      lastTurnMs: null,
      tokenFetchMs: null,
      pcConnectedMs: null,
      lastTurnEndAt: null,
      lastFirstReplyAudioAt: null,
      lastReplyLatencyMs: null,
      turnCount: 0,
    });
    connectStartRef.current = performance.now();

    try {
      // 1) Mic FIRST — the ephemeral token is short-lived (~60s). If we
      //    minted it before requesting mic permission, the iOS Safari
      //    permission prompt could easily expire the token.
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        },
      });
      micStreamRef.current = stream;

      // 2) Mint ephemeral client_secret.
      const tTokenStart = performance.now();
      console.info("[realtime] token-fetch-start", { at: tTokenStart });
      const environment = isPaymentsConfigured() ? getStripeEnvironment() : undefined;
      const session = await mint({
        data: {
          localTime: new Date().toISOString(),
          timezone:
            (typeof Intl !== "undefined" && Intl.DateTimeFormat().resolvedOptions().timeZone) ||
            null,
          ...(environment && { environment }),
        },
      });

      // Expose trial info to the UI (idle chip / upgrade card).
      if (session.trial) {
        setTrial({
          isTrial: session.trial.isTrial,
          remainingSeconds: session.trial.remainingSeconds,
          capSeconds: session.trial.capSeconds,
          limitReached: session.trial.isTrial && session.trial.remainingSeconds <= 0,
        });
      }

      // Start the usage clock now — SDP handshake and greeting will still
      // happen, but from the user's perspective this is when the session
      // began costing them minutes.
      sessionStartAtRef.current = performance.now();
      lastFlushAtRef.current = sessionStartAtRef.current;
      if (heartbeatIdRef.current) clearInterval(heartbeatIdRef.current);
      // Voice cost cap: hard client deadline given by the server, plus a
      // heartbeat that lets the server tell us to hang up.
      rtSessionIdRef.current = session.sessionId;
      rtStartedAtRef.current = performance.now();
      if (rtDeadlineTimerRef.current) clearTimeout(rtDeadlineTimerRef.current);
      rtDeadlineTimerRef.current = setTimeout(
        () => endRef.current("deadline"),
        Math.max(1000, session.deadlineAt - Date.now()),
      );
      heartbeatIdRef.current = setInterval(() => {
        void flushUsage();
        const sid = rtSessionIdRef.current;
        if (!sid) return;
        const startedAt = rtStartedAtRef.current ?? performance.now();
        void reportSession({
          data: {
            sessionId: sid,
            elapsedSeconds: Math.max(0, Math.floor((performance.now() - startedAt) / 1000)),
          },
        })
          .then((r) => {
            if (r?.endNow) endRef.current("server");
          })
          .catch(() => {
            /* best-effort */
          });
      }, TRIAL_VOICE_HEARTBEAT_MS);

      const tTokenEnd = performance.now();
      const tokenFetchMs = tTokenEnd - tTokenStart;
      console.info("[realtime] token-received", {
        at: tTokenEnd,
        tokenFetchMs: Math.round(tokenFetchMs),
        expiresInMs: session.expiresAt - Date.now(),
      });
      setMetrics((m) => ({ ...m, tokenFetchMs }));

      // 3) Peer connection.
      const pc = new RTCPeerConnection();
      pcRef.current = pc;

      pc.ontrack = (e) => {
        const el = remoteAudioRef.current;
        if (el && e.streams[0]) {
          el.srcObject = e.streams[0];
          el.play().catch(() => {
            /* user gesture already satisfied by click */
          });
        }
      };

      pc.onconnectionstatechange = () => {
        const s = pc.connectionState;
        if (s === "connected") {
          const now = performance.now();
          console.info("[realtime] peer-connection-established", {
            at: now,
            connectMs:
              connectStartRef.current != null ? Math.round(now - connectStartRef.current) : null,
          });
          setStatus("listening");
          setMetrics((m) => ({
            ...m,
            pcConnectedMs:
              connectStartRef.current != null ? now - connectStartRef.current : m.pcConnectedMs,
            connectMs:
              connectStartRef.current != null ? now - connectStartRef.current : m.connectMs,
          }));
        } else if (s === "disconnected" || s === "failed") {
          console.warn("[realtime] peer-connection-state", {
            at: performance.now(),
            state: s,
          });
          setStatus(s === "failed" ? "error" : "disconnected");
        } else {
          console.info("[realtime] peer-connection-state", {
            at: performance.now(),
            state: s,
          });
        }
      };

      pc.oniceconnectionstatechange = () => {
        const s = pc.iceConnectionState;
        console.info("[realtime] ice-connection-state", {
          at: performance.now(),
          state: s,
        });
        if (s === "disconnected" || s === "failed" || s === "closed") {
          setDebugEvents((prev) => [
            ...prev.slice(-9),
            { at: Date.now(), kind: "ice", message: s },
          ]);
        }
      };

      const dc = pc.createDataChannel("oai-events");
      dcRef.current = dc;
      dc.onmessage = (e) => handleEvent(typeof e.data === "string" ? e.data : "");
      let greetingSent = false;
      dc.onopen = () => {
        console.info("[realtime] datachannel-open", { at: performance.now() });
        if (greetingSent) return;
        greetingSent = true;
        const name = session.greetingName?.trim();
        const label = session.greetingLabel?.trim() || "Hi";
        const opener = name ? `${label}, ${name}.` : `${label}.`;
        const greetingInstructions = name
          ? `Greet ${name} warmly by saying exactly: "${opener}" No second sentence. Do not ask how you can help until the user speaks.`
          : `Greet the user warmly by saying exactly: "${opener}" No second sentence. Do not ask how you can help until the user speaks.`;

        try {
          dc.send(
            JSON.stringify({
              type: "response.create",
              response: { instructions: greetingInstructions },
            }),
          );
          console.info("[realtime] greeting-triggered", {
            hasName: Boolean(name),
          });
        } catch (err) {
          console.warn("[realtime] greeting-send-failed", err);
        }
      };
      dc.onclose = () => {
        console.warn("[realtime] datachannel-close", { at: performance.now() });
        setDebugEvents((prev) => [
          ...prev.slice(-9),
          { at: Date.now(), kind: "datachannel-close" },
        ]);
      };
      dc.onerror = (e) =>
        console.error("[realtime] datachannel-error", {
          at: performance.now(),
          event: e,
        });

      stream.getTracks().forEach((track) => pc.addTrack(track, stream));

      // 4) SDP handshake with OpenAI Realtime (new /v1/realtime/calls endpoint).
      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);

      const sdpRes = await fetch(
        `${OPENAI_REALTIME_CALLS_URL}?model=${encodeURIComponent(session.model)}`,
        {
          method: "POST",
          body: offer.sdp,
          headers: {
            Authorization: `Bearer ${session.clientSecret}`,
            "Content-Type": "application/sdp",
          },
        },
      );
      if (!sdpRes.ok) {
        const detail = await sdpRes.text().catch(() => "");
        throw new Error(`OpenAI SDP exchange failed (${sdpRes.status}): ${detail.slice(0, 160)}`);
      }
      const answerSdp = await sdpRes.text();
      await pc.setRemoteDescription({ type: "answer", sdp: answerSdp });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (isAIConsentError(e)) {
        setError(
          "Voice needs your permission to use AI. Allow AI features to start a conversation.",
        );
      } else if (msg.includes("trial_limit_reached")) {
        setTrial({ isTrial: true, remainingSeconds: 0, capSeconds: 0, limitReached: true });
        setError("Trial voice minutes used up.");
      } else if (msg.includes("voice_disabled")) {
        setVoiceUnavailable(true);
        try {
          sessionStorage.setItem(VOICE_OFF_KEY, "1");
        } catch {
          /* storage unavailable: the flag then lasts for this page only */
        }
        setError(LIVE_VOICE_OFF_MESSAGE);
      } else if (msg.includes("voice_session_active")) {
        setError("A voice session is already active. End it before starting another.");
      } else if (msg.includes("rate_limited")) {
        setError("Too many voice sessions. Try again in a moment.");
      } else if (msg.includes("ai_budget_exhausted")) {
        setError(DAILY_LIMIT_MESSAGE);
      } else if (msg.includes("ai_budget_unavailable")) {
        setError("Voice is temporarily unavailable. Please try again in a moment.");
      } else {
        setError(msg);
      }
      setStatus("error");
      await teardown();
    }
  }, [mint, handleEvent, teardown, flushUsage]);

  const disconnect = useCallback(async () => {
    await teardown();
    setStatus("idle");
  }, [teardown]);

  // Hard stop used by the server-given deadline and by server "endNow" replies.
  endRef.current = (reason: string) => {
    setError(
      reason === "deadline"
        ? "Voice session time limit reached. Start a new session to keep talking."
        : "Voice session ended.",
    );
    void disconnect();
  };

  // Withdrawing AI permission (Profile → Privacy) ends a live session at once:
  // the browser talks to OpenAI directly, so the server can't stop it.
  useEffect(
    () =>
      subscribeAIConsent(() => {
        if (getAIConsentState().status === "denied" && pcRef.current) void disconnect();
      }),
    [disconnect],
  );

  const toggleMute = useCallback(() => {
    const next = !muted;
    micStreamRef.current?.getAudioTracks().forEach((t) => (t.enabled = !next));
    setMuted(next);
  }, [muted]);

  useEffect(() => {
    return () => {
      void teardown();
    };
  }, [teardown]);

  return {
    status,
    error,
    voiceUnavailable,
    muted,
    transcript,
    debugEvents,
    metrics,
    trial,
    connect,
    disconnect,
    toggleMute,
    remoteAudioRef,
  };
}
