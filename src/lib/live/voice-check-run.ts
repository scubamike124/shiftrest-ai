/**
 * Runs one check conversation in the browser with the real page client (live-client.ts). The
 * "microphone" is a recorded question played into a Web Audio stream; no real microphone is used.
 */
import { LiveClient, type LiveStatus } from "./live-client";
import type { LiveEnd } from "./live-lines";
import type { CheckResult, CheckStep, CheckTurn } from "./voice-check-plan";

export type Clip = { buffer: AudioBuffer; speechEnd: number };
export type CheckRig = {
  ctx: AudioContext;
  audio: HTMLAudioElement;
  clips: Record<string, Clip>;
  request(body: string, signal: AbortSignal): Promise<Response>;
  /** Told the client, so that the page can end the call when it is left. */
  onClient(c: LiveClient | null): void;
};

const LOUD = 0.01;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Where the last word of a recording ends, in seconds (the file has a little silence after it). */
export function speechEnd(samples: Float32Array, rate: number): number {
  const block = Math.round(rate / 100);
  for (let i = samples.length - block; i > 0; i -= block) {
    let sum = 0;
    for (let k = 0; k < block; k++) sum += samples[i + k] ** 2;
    if (Math.sqrt(sum / block) > 0.015) return (i + block) / rate;
  }
  return samples.length / rate;
}

export async function runConversation(rig: CheckRig, step: CheckStep): Promise<CheckResult> {
  const { ctx, audio } = rig;
  let status = "idle" as LiveStatus;
  let ended: LiveEnd | null = null;
  let refused: string | null = null;
  let reply = "";
  let mic: MediaStreamAudioDestinationNode | null = null;
  let pc: RTCPeerConnection | null = null;
  let analyser: AnalyserNode | null = null;
  const samples = new Float32Array(1024);

  // Between calls the element plays silence instead of stopping: Safari lets only an element that
  // a tap has started go on, and here one tap starts all calls.
  const idle = ctx.createMediaStreamDestination().stream;
  const client = new LiveClient({
    audio: {
      play: () => audio.play(),
      pause: () => {},
      get muted() {
        return audio.muted;
      },
      set muted(v) {
        audio.muted = v;
      },
      get srcObject() {
        return audio.srcObject;
      },
      set srcObject(v) {
        audio.srcObject = v ?? idle;
        void audio.play().catch(() => undefined);
      },
    },
    silence: () => ctx.createMediaStreamDestination().stream.getAudioTracks()[0] ?? null,
    getUserMedia: async () => {
      mic = ctx.createMediaStreamDestination();
      return mic.stream;
    },
    createPeer: () => {
      pc = new RTCPeerConnection();
      pc.addEventListener("track", (e) => {
        try {
          analyser = ctx.createAnalyser();
          analyser.fftSize = 1024;
          ctx.createMediaStreamSource(new MediaStream([e.track])).connect(analyser);
        } catch {
          analyser = null; // the connection's own statistics are used then
        }
      });
      return pc;
    },
    request: async (body, signal) => {
      const res = await rig.request(
        JSON.stringify({ ...JSON.parse(body), engine: step.engine }),
        signal,
      );
      if (!res.ok) {
        const b = (await res
          .clone()
          .json()
          .catch(() => ({}))) as {
          code?: string;
          provider?: { code?: string; status?: number | null };
        };
        refused = [b.code ?? `http_${res.status}`, b.provider?.status, b.provider?.code]
          .filter((x) => x !== undefined && x !== null)
          .join(":")
          .replace(/[^a-z0-9_.:-]/gi, "_")
          .slice(0, 60);
      }
      return res;
    },
    onStatus: (s) => (status = s),
    onText: (who, d) => {
      if (who === "assistant") reply += d;
    },
    onUserTurn: () => {},
    onCrisis: () => {},
    onEnd: (e) => (ended = e),
  });
  rig.onClient(client);

  const loud = async (): Promise<boolean> => {
    if (analyser) {
      analyser.getFloatTimeDomainData(samples);
      let sum = 0;
      for (const v of samples) sum += v * v;
      if (Math.sqrt(sum / samples.length) > LOUD) return true;
    }
    let level = 0;
    (await pc?.getStats().catch(() => null))?.forEach((s) => {
      const r = s as { type: string; kind?: string; audioLevel?: number };
      if (r.type === "inbound-rtp" && r.kind === "audio")
        level = Math.max(level, r.audioLevel ?? 0);
    });
    return level > LOUD;
  };
  const until = async (ok: () => boolean, ms: number) => {
    const limit = performance.now() + ms;
    while (!ok() && !ended && performance.now() < limit) await sleep(30);
    return ok() && !ended;
  };

  const began = performance.now();
  const turns: CheckTurn[] = [];
  let connectMs: number | null = null;
  void client.start(step.mode, {});
  if (await until(() => status === "listening", 16_000)) {
    connectMs = Math.round(performance.now() - began);
    for (const [i, name] of step.clips.entries()) {
      if (i > 0 && step.mode === "tap") await client.tap();
      if (!(await until(() => status === "listening" && mic !== null, 8000))) break;
      await sleep(400);
      reply = "";
      const clip = rig.clips[name];
      const source = ctx.createBufferSource();
      source.buffer = clip.buffer;
      source.connect(mic!);
      const at = performance.now();
      source.start();
      const spokenAt = at + clip.speechEnd * 1000;
      const turn: CheckTurn = {
        firstSoundMs: null,
        heardMs: 0,
        chars: 0,
        playing: false,
        complete: false,
      };
      const time0 = audio.currentTime;
      let last = performance.now();
      const limit = spokenAt + 25_000;
      let answered = false;
      while (!ended && performance.now() < limit) {
        await sleep(25);
        const isLoud = await loud();
        const t = performance.now();
        // An answer that begins before the question has ended is a mistake of its own: it shows
        // as a time below zero and as an answer to half a question.
        if (isLoud && (reply || t > spokenAt)) {
          turn.firstSoundMs ??= Math.round(t - spokenAt);
          turn.heardMs += Math.min(200, t - last);
          if (!audio.paused && !audio.muted && audio.volume > 0 && audio.currentTime > time0)
            turn.playing = true;
        }
        last = t;
        if ((status as LiveStatus) === "speaking") answered = true;
        else if (answered && turn.firstSoundMs !== null) break;
      }
      turn.heardMs = Math.round(turn.heardMs);
      const text = reply.trim();
      turn.chars = text.length;
      turn.complete =
        /[.!?…]["'”’)]*$/.test(text) &&
        turn.heardMs >= text.length * 30 &&
        (turn.firstSoundMs ?? -1) >= 0;
      turns.push(turn);
      if (turn.firstSoundMs === null) break;
    }
  }
  const end = ended ?? "finished";
  client.end();
  rig.onClient(null);
  return {
    stage: step.stage,
    engine: step.engine,
    mode: step.mode,
    refused,
    connectMs,
    end,
    turns,
    expected: step.clips.length,
  };
}
