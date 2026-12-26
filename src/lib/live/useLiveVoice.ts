// React wrapper of a live voice call (live-client.ts) for the Companion.
import { useCallback, useEffect, useRef, useState } from "react";
import { supabase } from "@/integrations/supabase/client";
import { aiFetch, getAIConsentState, subscribeAIConsent } from "@/lib/ai/consent-client";
import { getSharedAudioContext } from "@/lib/voice/shared-audio-context";
import {
  leavePlaybackSession,
  microphoneReleased,
  microphoneWanted,
} from "@/lib/voice/audio-session";
import { LiveClient, type AnswerNumbers, type LiveMode, type LiveStatus } from "./live-client";
import { mixer } from "@/lib/sounds/mixer";
import { watchHeadphones } from "./headphones";
import type { LiveEnd } from "./live-lines";
import { steadyStream } from "./steady-stream";

export type LiveHandlers = {
  onText(who: "user" | "assistant", delta: string): void;
  onUserTurn(text: string): void;
  /** A typed message the talk could not take; the talk is over. */
  onUnanswered(text: string): void;
  onCrisis(): void;
  onEnd(end: LiveEnd, line: string | null): void;
  /** Voice replies are off or it is quiet time: the answer is shown, not heard. */
  quiet(): boolean;
};

/** Silence for while the microphone is closed, from the audio context the tap has started. */
function silentStream() {
  try {
    const ctx = getSharedAudioContext();
    if (!ctx) return null;
    if (ctx.state !== "running") void ctx.resume().catch(() => undefined);
    return steadyStream(ctx);
  } catch {
    return null;
  }
}

const accessToken = async () => (await supabase.auth.getSession()).data.session?.access_token;

export function useLiveVoice(handlers: LiveHandlers) {
  const h = useRef(handlers);
  h.current = handlers;
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const clientRef = useRef<LiveClient | null>(null);
  const [status, setStatus] = useState<LiveStatus>("idle");
  const [mode, setMode] = useState<LiveMode>("tap");
  const [denied, setDenied] = useState(false);

  /** Call directly inside the tap. */
  const start = useCallback((m: LiveMode, messages: { role: string; content: string }[]) => {
    const audio = audioRef.current;
    if (!audio || clientRef.current?.active) return;
    setMode(m);
    setDenied(false);
    // The iPhone's audio session is WebKit's own choice while a microphone is in use, and sleep
    // sounds pause for the call. Both are put back in onEnd, however the call ends.
    microphoneWanted();
    mixer.pauseForCall();
    let silence: ReturnType<typeof silentStream> = null;
    // The page names its call, so that it can end it whatever has become of the server's answer.
    const callId = crypto.randomUUID();
    let token: string | undefined;
    let asked = false;
    const beganAt = Date.now();
    let connectMs: number | null = null;
    const answers: AnswerNumbers[] = [];
    /** Ends the call in the books, and at the voice service. Numbers only: how fast and whole it was. */
    const report = (end: LiveEnd, idle: boolean) => {
      if (!asked) return;
      const body = JSON.stringify({
        call: callId,
        page: "companion",
        engine: "direct",
        mode: m,
        end,
        idle,
        connectMs,
        turns: answers.slice(-40),
      });
      // Sent in this very moment (the page may be going away), and once more if it did not arrive.
      const send = () =>
        fetch("/api/live", {
          method: "PUT",
          keepalive: true,
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
          body,
        }).then((r) => {
          if (r.status >= 500) throw new Error();
        });
      void send().catch(() => setTimeout(() => void send().catch(() => undefined), 1500));
    };
    const client = new LiveClient({
      audio,
      silence: () => {
        silence = silentStream();
        return silence?.stream.getAudioTracks()[0] ?? null;
      },
      quiet: () => h.current.quiet(),
      getUserMedia: (c) =>
        navigator.mediaDevices?.getUserMedia
          ? navigator.mediaDevices.getUserMedia(c)
          : Promise.reject(new Error("no microphone")),
      createPeer: () => new RTCPeerConnection(),
      request: async (body, signal) => {
        token = await accessToken();
        asked = true;
        return aiFetch("/api/live", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            ...(token ? { Authorization: `Bearer ${token}` } : {}),
          },
          body,
          signal,
        });
      },
      onStatus: (s) => {
        if (s === "listening") connectMs ??= Date.now() - beganAt;
        if (s === "listening") void headphones.look();
        setStatus(s);
      },
      onText: (who, d) => h.current.onText(who, d),
      onUserTurn: (t) => h.current.onUserTurn(t),
      onUnanswered: (t) => h.current.onUnanswered(t),
      onAnswer: (a) => answers.push(a),
      onCrisis: () => h.current.onCrisis(),
      onEnd: (end, line, idle) => {
        headphones.stop();
        silence?.release();
        microphoneReleased();
        void mixer.resumeAfterCall();
        report(end, idle);
        if (end === "mic_denied") setDenied(true);
        h.current.onEnd(end, line);
      },
    });
    const headphones = watchHeadphones(navigator.mediaDevices, () => client.end("sound"));
    clientRef.current = client;
    void client.start(m, {
      call: callId,
      messages,
      localTime: new Date().toISOString(),
      timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    });
  }, []);

  const tap = useCallback(() => void clientRef.current?.tap(), []);
  const say = useCallback((text: string) => clientRef.current?.say(text) ?? false, []);
  const end = useCallback((why?: LiveEnd) => clientRef.current?.end(why), []);

  // Nobody talks to a page that is not on the screen: locking the phone, going home or leaving the
  // page ends the call and closes the microphone. Withdrawing the AI permission does too.
  useEffect(() => {
    const hidden = () => {
      if (document.visibilityState === "hidden") clientRef.current?.end("hidden");
    };
    const leave = () => clientRef.current?.end("hidden");
    document.addEventListener("visibilitychange", hidden);
    window.addEventListener("pagehide", leave);
    const off = subscribeAIConsent(() => {
      if (getAIConsentState().status === "denied") clientRef.current?.end("consent");
    });
    return () => {
      document.removeEventListener("visibilitychange", hidden);
      window.removeEventListener("pagehide", leave);
      off();
      leave();
      leavePlaybackSession();
    };
  }, []);

  return { status, mode, denied, active: status !== "idle", audioRef, start, tap, say, end };
}
