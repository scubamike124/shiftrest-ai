// React wrapper of a live voice call (live-client.ts) for the Companion.
import { useCallback, useEffect, useRef, useState } from "react";
import { supabase } from "@/integrations/supabase/client";
import { aiFetchNow, getAIConsentState, subscribeAIConsent } from "@/lib/ai/consent-client";
import { getSharedAudioContext } from "@/lib/voice/shared-audio-context";
import {
  leavePlaybackSession,
  microphoneReleased,
  microphoneWanted,
} from "@/lib/voice/audio-session";
import { mixer } from "@/lib/sounds/mixer";
import { watchHeadphones } from "./headphones";
import { createAccessTokenCache } from "@/lib/companion/access-token-cache";
import { hearsSound, holdSpeech } from "./held-speech";
import {
  LiveClient,
  type AnswerNumbers,
  type LiveMode,
  type LiveStatus,
  type LiveStep,
  type MicView,
} from "./live-client";
import { LiveReports } from "./live-reports";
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

type Talk = {
  client: LiveClient;
  start(mode: LiveMode, messages: { role: string; content: string }[]): void;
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

/** From memory: reading it from storage can take long, and would do so in the middle of a tap. */
const token = createAccessTokenCache({
  getSession: async () => (await supabase.auth.getSession()).data.session,
});

const MIC_KNOWN = "restpilot.micKnown";
const micKnown = (known?: boolean) => {
  try {
    if (known === true) localStorage.setItem(MIC_KNOWN, "1");
    if (known === false) localStorage.removeItem(MIC_KNOWN);
    return localStorage.getItem(MIC_KNOWN) === "1";
  } catch {
    return false;
  }
};

/** Ends a talk in the books and keeps its numbers. `keepalive`: the page may be going away. */
const putReport = async (body: string) => {
  const t = await token.get();
  const { status } = await fetch("/api/live", {
    method: "PUT",
    keepalive: true,
    headers: { "Content-Type": "application/json", ...(t && { Authorization: `Bearer ${t}` }) },
    body,
  });
  if (status === 401) token.clear(); // the next try reads a new one
  return status;
};
let kept: LiveReports | null = null;
const reports = () => (kept ??= new LiveReports(localStorage, putReport));

/** The connection takes longer than it should: the page says so. */
const SLOW_MS = 4000;
/** What is prepared is used for ten minutes (live-client.ts). */
const STAY_READY_MS = 9 * 60_000;
/**
 * On the live site a server that is not asked for more than about a minute is stopped, and the next start waits
 * a second or more for a new one (measured 2026-12-26: still there after 30 s, gone after 90 s in two of three
 * tries). So it is asked this often while the page is on the screen, and somebody has just used it.
 */
const WARM_MS = 45_000;
const USED_MS = 5 * 60_000;

export function useLiveVoice(handlers: LiveHandlers) {
  const h = useRef(handlers);
  h.current = handlers;
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const clientRef = useRef<LiveClient | null>(null);
  const nextRef = useRef<Talk | null>(null);
  const warmAt = useRef(0);
  const usedAt = useRef(0);
  const warming = useRef(false);
  const [status, setStatus] = useState<LiveStatus>("idle");
  const [mode, setMode] = useState<LiveMode>("tap");
  const [denied, setDenied] = useState(false);
  /** What is certain about the microphone (live-client.ts); red and "listening" only for "hearing". */
  const [mic, setMic] = useState<MicView>("off");
  const [slow, setSlow] = useState(false);

  /** One talk: its client, and what is measured of it. Made before the tap, so that the tap starts it at once. */
  const makeTalk = useCallback((): Talk | null => {
    const audio = audioRef.current;
    if (!audio || typeof RTCPeerConnection === "undefined") return null;
    let silence: ReturnType<typeof silentStream> = null;
    let headphones: ReturnType<typeof watchHeadphones> | undefined;
    let slowTimer: ReturnType<typeof setTimeout> | undefined;
    /** The page names its call, so that it can end it whatever has become of the server's answer. */
    let callId = "";
    let asked = false;
    let beganAt = 0;
    let user = "";
    let talkMode: LiveMode = "tap";
    let tries = 1;
    let heldMs = 0;
    let steps: Partial<Record<LiveStep, number>> = {};
    let server: Record<string, number> = {};
    const answers: AnswerNumbers[] = [];
    /** Ends the call in the books, and at the voice service. Numbers only: how fast and whole it was. */
    const report = (end: LiveEnd, idle: boolean) => {
      if (!asked) return;
      asked = false;
      void reports().add(user, {
        call: callId,
        page: "companion",
        engine: "direct",
        mode: talkMode,
        end,
        idle,
        tries,
        // Two different things: from the tap to the talk, with its steps, and (in `turns`) from the end
        // of the user's words to the answer.
        connectMs: steps.live ?? null,
        steps,
        server,
        heldMs,
        turns: answers.slice(-40),
      });
    };
    const client = new LiveClient({
      audio,
      retries: 1,
      micKnown,
      silence: () => {
        silence = silentStream();
        return silence?.stream.getAudioTracks()[0] ?? null;
      },
      hold: (mic, onRecording) => {
        const ctx = getSharedAudioContext();
        return ctx && holdSpeech(ctx, mic, onRecording);
      },
      hears: (mic, onSound) => {
        const ctx = getSharedAudioContext();
        try {
          return ctx && hearsSound(ctx, mic, onSound);
        } catch {
          return null;
        }
      },
      listens: () => getSharedAudioContext()?.state === "running",
      wake: async () => {
        const ctx = getSharedAudioContext();
        if (!ctx) return false;
        await Promise.race([
          ctx.resume().catch(() => undefined),
          new Promise((ok) => setTimeout(ok, 700)),
        ]);
        return ctx.state === "running";
      },
      onMic: setMic,
      quiet: () => h.current.quiet(),
      getUserMedia: (c) =>
        navigator.mediaDevices?.getUserMedia
          ? navigator.mediaDevices.getUserMedia(c)
          : Promise.reject(new Error("no microphone")),
      createPeer: () => new RTCPeerConnection(),
      request: async (body, signal) => {
        const t = await token.get();
        signal.throwIfAborted();
        asked = true;
        return aiFetchNow("/api/live", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            ...(t && { Authorization: `Bearer ${t}` }),
          },
          body,
          signal,
        });
      },
      onStep: (step) => {
        steps[step] ??= Date.now() - beganAt;
        if (step === "mic") micKnown(true);
      },
      onServerSteps: (ms) => (server = ms),
      onHeld: (ms) => (heldMs = ms),
      onRetry: (end) => {
        report(end, true);
        // The next connection is measured on its own, from the same tap; the microphone stays as it is.
        const { mic: opened, recording: rec } = steps;
        steps = {
          ...(opened !== undefined && { mic: opened }),
          ...(rec !== undefined && { recording: rec }),
        };
        server = {};
        tries++;
      },
      onStatus: (s) => {
        if (s !== "connecting") {
          clearTimeout(slowTimer);
          setSlow(false);
        }
        if (s === "listening") void headphones?.look();
        setStatus(s);
      },
      onText: (who, d) => h.current.onText(who, d),
      onUserTurn: (t) => h.current.onUserTurn(t),
      onUnanswered: (t) => h.current.onUnanswered(t),
      onAnswer: (a) => answers.push(a),
      onCrisis: () => h.current.onCrisis(),
      onEnd: (end, line, idle) => {
        headphones?.stop();
        silence?.release();
        microphoneReleased();
        void mixer.resumeAfterCall();
        report(end, idle);
        if (end === "mic_denied") {
          micKnown(false);
          setDenied(true);
        }
        h.current.onEnd(end, line);
        // Ready for the next one; not when the page is going away.
        if (end !== "hidden") setTimeout(() => getReady.current(), 0);
      },
    });
    return {
      client,
      start(m, messages) {
        talkMode = m;
        beganAt = Date.now();
        user = getAIConsentState().userId ?? "";
        headphones = watchHeadphones(navigator.mediaDevices, () => client.end("sound"));
        slowTimer = setTimeout(() => setSlow(true), SLOW_MS);
        void client.start(m, () => ({
          after: callId || undefined, // the connection that has failed, if it is not the first one
          call: (callId = crypto.randomUUID()),
          messages,
          localTime: new Date().toISOString(),
          timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
        }));
      },
    };
  }, []);

  /**
   * What can be done before the tap: the page's half of the connection, the token, and a server that is
   * awake. Nothing here opens the microphone, reaches the voice service, or books a minute.
   */
  const getReady = useRef((_used?: boolean) => {});
  /** `used`: somebody is here (the page was opened, is back on the screen, or a talk has ended). */
  getReady.current = (used = true) => {
    if (document.visibilityState !== "visible" || clientRef.current?.active) return;
    const { status: consent, userId } = getAIConsentState();
    if (consent !== "granted" || !userId) return;
    nextRef.current?.client.dropSpare();
    nextRef.current = makeTalk();
    nextRef.current?.client.prepare();
    if (used) usedAt.current = Date.now();
    void (async () => {
      if (await token.get()) void reports().flush(userId);
    })().catch(() => undefined);
    keepWarm.current();
  };
  /** One small request that only reads: it loads what a start needs, and books and costs nothing. */
  const keepWarm = useRef(() => {});
  keepWarm.current = () => {
    const now = Date.now();
    const wanted = () =>
      document.visibilityState === "visible" &&
      !clientRef.current?.active &&
      getAIConsentState().status === "granted";
    if (warming.current || !wanted()) return;
    if (now - warmAt.current < WARM_MS || now - usedAt.current > USED_MS) return;
    warmAt.current = now;
    warming.current = true;
    void (async () => {
      const t = await token.get();
      // The page may have been left, or the permission taken back, in the meantime.
      if (t && wanted())
        await fetch("/api/live", {
          headers: { Authorization: `Bearer ${t}` },
          signal: AbortSignal.timeout(20_000),
        });
    })()
      .catch(() => undefined) // the tap does without it
      .finally(() => (warming.current = false));
  };

  /** Call directly inside the tap. */
  const start = useCallback(
    (m: LiveMode, messages: { role: string; content: string }[]) => {
      if (clientRef.current?.active) return;
      const talk = nextRef.current ?? makeTalk();
      nextRef.current = null;
      if (!talk) return;
      clientRef.current = talk.client;
      setMode(m);
      setDenied(false);
      // The iPhone's audio session is WebKit's own choice while a microphone is in use, and sleep
      // sounds pause for the call. Both are put back in onEnd, however the call ends.
      microphoneWanted();
      mixer.pauseForCall();
      talk.start(m, messages);
    },
    [makeTalk],
  );

  const tap = useCallback(() => void clientRef.current?.tap(), []);
  const say = useCallback((text: string) => clientRef.current?.say(text) ?? false, []);
  const end = useCallback((why?: LiveEnd) => clientRef.current?.end(why), []);

  useEffect(() => {
    const again = () => getReady.current();
    again();
    const { data } = supabase.auth.onAuthStateChange((_e, session) => {
      token.set(session);
    });
    const offConsent = subscribeAIConsent(again);
    document.addEventListener("visibilitychange", again);
    window.addEventListener("online", again);
    const often = setInterval(() => getReady.current(false), STAY_READY_MS); // a page that stays open
    const warm = setInterval(() => keepWarm.current(), WARM_MS + 500);
    const used = () => {
      usedAt.current = Date.now();
      keepWarm.current();
    };
    document.addEventListener("pointerdown", used, { passive: true });
    return () => {
      clearInterval(often);
      clearInterval(warm);
      document.removeEventListener("pointerdown", used);
      data.subscription.unsubscribe();
      offConsent();
      document.removeEventListener("visibilitychange", again);
      window.removeEventListener("online", again);
      nextRef.current?.client.dropSpare();
      nextRef.current = null;
    };
  }, []);

  /** The page shows the element only when it has loaded; then it can be made ready. */
  const audioElement = useCallback((el: HTMLAudioElement | null) => {
    audioRef.current = el;
    if (el) getReady.current();
  }, []);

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

  return {
    status,
    mode,
    denied,
    mic,
    slow,
    active: status !== "idle",
    audioElement,
    start,
    tap,
    say,
    end,
  };
}
