/**
 * /lab/pilot-realtime: the voice check. For testers and admins; anybody else sees "Not found".
 *
 * One tap, then it runs by itself: recorded questions are played into real calls with both voice
 * engines, and only numbers are kept (api/live-check.ts). It uses no microphone and nothing of the
 * signed-in account. It does not check the real microphone, the silent switch, Bluetooth or the
 * iPhone app.
 */
import { createFileRoute } from "@tanstack/react-router";
import { useEffect, useRef, useState } from "react";
import { supabase } from "@/integrations/supabase/client";
import type { LiveClient } from "@/lib/live/live-client";
import type { LiveEngine } from "@/lib/live/live-pricing";
import {
  CONVERSATIONS,
  nextStep,
  passed,
  report,
  type CheckResult,
} from "@/lib/live/voice-check-plan";
import { runConversation, speechEnd, type Clip } from "@/lib/live/voice-check-run";
import { steadyStream } from "@/lib/live/steady-stream";

export const Route = createFileRoute("/_authenticated/lab/pilot-realtime")({
  head: () => ({
    meta: [{ title: "Voice check | RestPilot" }, { name: "robots", content: "noindex,nofollow" }],
  }),
  component: VoiceCheck,
});

const KEY = "restpilot.voiceCheck.v2"; /* a new number with every corrected check */
type Saved = { run: string; results: CheckResult[] };
type State = { ok: true; spent: number; perMinute: Partial<Record<LiveEngine, number>> };

function load(): Saved {
  try {
    const s = JSON.parse(localStorage.getItem(KEY) ?? "") as Saved;
    if (typeof s.run === "string" && Array.isArray(s.results)) return s;
  } catch {
    /* a new run */
  }
  return { run: Math.random().toString(16).slice(2, 10), results: [] };
}

/** The server settles a call a moment after it has ended. */
async function cutAnswers(id: string): Promise<number | null> {
  for (let i = 0; i < 10; i++) {
    await new Promise((r) => setTimeout(r, 700));
    const res = await call("GET", undefined, undefined, `?call=${id}`).catch(() => null);
    const { cut } = (res?.ok ? await res.json() : {}) as { cut?: number | null };
    if (cut !== undefined) return cut;
  }
  return null;
}

async function call(
  method: string,
  body?: string,
  signal?: AbortSignal,
  query = "",
): Promise<Response> {
  const { data } = await supabase.auth.getSession();
  return fetch(`/api/live-check${query}`, {
    method,
    body,
    signal,
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${data.session?.access_token ?? ""}`,
    },
  });
}

const STOPPED: Record<string, string> = {
  hidden: "Stopped because this page was left or the phone was locked. Tap Continue.",
  budget_used: "Stopped: the $1 limit for this check is used up. The results so far are saved.",
  offline: "Stopped: no connection. Tap Continue when you are online.",
  sound: "Stopped because the phone paused the sound. Tap Continue.",
  error: "Stopped by an error. Tap Continue to try again.",
};

/**
 * The reading voice and the speech recognition that take over in January and February
 * (speech-models.server.ts): one sentence is read aloud and written down again.
 */
async function trySuccessors(play: (sound: Blob) => void): Promise<string> {
  const { data } = await supabase.auth.getSession();
  const headers = { Authorization: `Bearer ${data.session?.access_token ?? ""}` };
  const begun = performance.now();
  const spoken = await fetch("/api/tts", {
    method: "POST",
    headers: { ...headers, "Content-Type": "application/json" },
    body: JSON.stringify({ text: SENTENCE, next: true }),
  });
  if (!spoken.ok) return `The new reading voice does not work (${spoken.status}).`;
  const sound = await spoken.blob();
  const read = ((performance.now() - begun) / 1000).toFixed(1);
  play(sound);
  const form = new FormData();
  form.append("file", sound, "recording.wav");
  form.append("language", "en");
  form.append("next", "1");
  const sent = performance.now();
  const heard = await fetch("/api/stt", { method: "POST", headers, body: form });
  const { text } = (await heard.json().catch(() => ({}))) as { text?: string };
  const wrote = ((performance.now() - sent) / 1000).toFixed(1);
  return heard.ok && text
    ? `New reading voice: ${read} s, ${sound.type}. New recognition: ${wrote} s, "${text}"`
    : `New reading voice: ${read} s, ${sound.type}. The new recognition does not work (${heard.status}).`;
}
const SENTENCE = "Good evening. A nap of twenty minutes before the night shift is enough.";

function VoiceCheck() {
  const [allowed, setAllowed] = useState<boolean | null>(null);
  const [line, setLine] = useState("Ready. It takes about nine minutes. Keep this page open.");
  const [facts, setFacts] = useState<string[]>([]);
  const [running, setRunning] = useState(false);
  const [started, setStarted] = useState(false);
  const [finished, setFinished] = useState(false);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const clientRef = useRef<LiveClient | null>(null);
  const stopRef = useRef<string | null>(null);

  useEffect(() => {
    void call("GET")
      .then((r) => setAllowed(r.ok))
      .catch(() => setAllowed(false));
    setStarted(load().results.length > 0);
    setFacts(report(load().results));
    const left = () => {
      if (document.visibilityState !== "hidden") return;
      stopRef.current = "hidden";
      clientRef.current?.end("hidden");
    };
    const leave = () => {
      stopRef.current = "hidden";
      clientRef.current?.end("hidden");
    };
    document.addEventListener("visibilitychange", left);
    window.addEventListener("pagehide", leave);
    return () => {
      document.removeEventListener("visibilitychange", left);
      window.removeEventListener("pagehide", leave);
      leave();
    };
  }, []);

  async function go() {
    const audio = audioRef.current;
    if (!audio || running) return;
    stopRef.current = null;
    setRunning(true);
    setLine("Running. Keep this page open.");
    // Inside the tap: the sound output and the audio element need it.
    const ctx = new AudioContext();
    void ctx.resume();
    const idle = steadyStream(ctx);
    audio.srcObject = idle.stream;
    void audio.play().catch(() => undefined);
    const lock = await (
      navigator as Navigator & {
        wakeLock?: { request(t: "screen"): Promise<{ release(): Promise<void> }> };
      }
    ).wakeLock
      ?.request("screen")
      .catch(() => null);
    const saved = load();
    let why: string | null = null;
    try {
      const clips: Record<string, Clip> = {};
      for (const name of ["coffee", "nap", "asleep"]) {
        const file = await fetch(`/lab/${name}.mp3`);
        const buffer = await ctx.decodeAudioData(await file.arrayBuffer());
        clips[name] = { buffer, speechEnd: speechEnd(buffer.getChannelData(0), buffer.sampleRate) };
      }
      for (;;) {
        if ((why = stopRef.current)) break;
        // After a phone call or Siri the iPhone may never answer this.
        if (ctx.state !== "running")
          await Promise.race([ctx.resume(), new Promise((r) => setTimeout(r, 3000))]);
        if ((ctx.state as string) !== "running") {
          why = "sound";
          break;
        }
        const state = await call("GET");
        if (!state.ok) {
          why = "error";
          break;
        }
        const { perMinute } = (await state.json()) as State;
        const step = nextStep(saved.results, perMinute);
        if ("done" in step) {
          await call(
            "PUT",
            JSON.stringify({ run: saved.run, done: step.done, engine: step.engine }),
          );
          localStorage.removeItem(KEY); // the numbers are on the server; the next tap is a new run
          setStarted(false);
          setFinished(true);
          setLine(
            step.done === "passed"
              ? "Finished. All conversations passed. The numbers are saved; you can close this page."
              : "Finished. Not everything passed. The numbers are saved; you can close this page.",
          );
          return;
        }
        const n = saved.results.length;
        setLine(
          `Running, conversation ${n + 1} of about ${2 + 2 * CONVERSATIONS}. Keep this page open.`,
        );
        const result = await runConversation(
          {
            ctx,
            audio,
            clips,
            request: (body, signal) => call("POST", body, signal),
            cutAnswers,
            onClient: (c) => (clientRef.current = c),
          },
          step,
        );
        // A conversation that was cut off by leaving the page says nothing about the engine.
        if ((why = stopRef.current)) break;
        if (result.refused?.startsWith("budget_used")) {
          why = "budget_used";
          break;
        }
        if (result.connectMs === null && result.refused === null && !navigator.onLine) {
          why = "offline";
          break;
        }
        saved.results.push(result);
        localStorage.setItem(KEY, JSON.stringify(saved));
        setStarted(true);
        setFacts(report(saved.results));
        const kept = await call(
          "PUT",
          JSON.stringify({ run: saved.run, n: n + 1, ok: passed(result), ...result }),
        );
        if (!kept.ok) {
          why = "error";
          break;
        }
        await new Promise((r) => setTimeout(r, 500));
      }
    } catch {
      why = navigator.onLine ? "error" : "offline";
    } finally {
      clientRef.current?.end();
      setRunning(false);
      audio.pause();
      audio.srcObject = null;
      idle.release();
      void ctx.close().catch(() => undefined);
      void lock?.release().catch(() => undefined);
    }
    setLine(STOPPED[why ?? "error"] ?? STOPPED.error);
  }

  if (allowed === null) return <div className="p-8 text-sm">One moment.</div>;
  if (!allowed) return <div className="p-8 text-sm">Not found.</div>;
  return (
    <main className="mx-auto max-w-md p-6">
      <h1 className="text-xl font-semibold">Voice check</h1>
      <p className="mt-2 text-sm text-muted-foreground">
        You don&apos;t need to say anything. You will hear short answers.
      </p>
      <p className="mt-6 text-base" role="status" aria-live="polite">
        {line}
      </p>
      {facts.length > 0 && (
        <ul className="mt-4 space-y-1 text-sm text-muted-foreground">
          {facts.map((f) => (
            <li key={f}>{f}</li>
          ))}
        </ul>
      )}
      {!running && (
        <button
          className="mt-4 rounded-full bg-primary px-6 py-3 text-base font-semibold text-primary-foreground"
          onClick={() => void go()}
        >
          {started ? "Continue" : finished ? "Run it again" : "Start the check"}
        </button>
      )}
      {!running && (
        <button
          className="mt-4 block text-sm underline"
          onClick={() => {
            const player = new Audio();
            void player.play().catch(() => undefined); // inside the tap
            setLine("One moment.");
            void trySuccessors((sound) => {
              player.src = URL.createObjectURL(sound);
              void player.play().catch(() => undefined);
            }).then(setLine, () => setLine("No connection."));
          }}
        >
          Try the reading voice of January
        </button>
      )}
      <audio ref={audioRef} playsInline className="hidden" />
    </main>
  );
}
