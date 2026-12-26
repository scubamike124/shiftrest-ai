/**
 * Runs one check conversation in the browser with the real page client (live-client.ts). The
 * "microphone" is a recorded question played into a Web Audio stream; no real microphone is used.
 */
import { LiveClient, type LiveStatus } from "./live-client";
import { steadyStream } from "./steady-stream";
import type { LiveEnd } from "./live-lines";
import type { CheckResult, CheckStep, CheckTurn } from "./voice-check-plan";

export type Clip = { buffer: AudioBuffer; speechEnd: number };
export type CheckRig = {
  ctx: AudioContext;
  audio: HTMLAudioElement;
  clips: Record<string, Clip>;
  request(body: string, signal: AbortSignal): Promise<Response>;
  /** How many answers of this call the voice service did not finish; null when it does not say. */
  cutAnswers(call: string): Promise<number | null>;
  /** Told the client, so that the page can end the call when it is left. */
  onClient(c: LiveClient | null): void;
};

const LOUD = 0.01;
/** Normal speech takes 60 to 70 ms per character; an answer heard for less than this was cut. */
const MS_PER_CHAR = 45;
/** Text that ends with its sentence. */
const FINISHED = /[.!?…]["'”’)]*$/;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Where the last word of a recording ends, in seconds (the files end within 20 ms of it). */
export function speechEnd(samples: Float32Array, rate: number): number {
  const block = Math.round(rate / 100);
  for (let i = samples.length - block; i > 0; i -= block) {
    let sum = 0;
    for (let k = 0; k < block; k++) sum += samples[i + k] ** 2;
    if (Math.sqrt(sum / block) > 0.015) return (i + block) / rate;
  }
  return samples.length / rate;
}

/**
 * When an answer was first heard, and for how long. The text of an answer takes another route than
 * its sound and can arrive later, so a sound is held until text follows; one that is followed by a
 * second of quiet without any text was noise and is forgotten.
 */
export class HeardAnswer {
  private start: number | null = null;
  private lastLoud = 0;
  private last: number | null = null;
  private text = false;
  private ms = 0;
  private wasPlaying = false;

  push(at: number, loud: boolean, hasText: boolean, playing: boolean) {
    const step = Math.min(200, at - (this.last ?? at));
    this.last = at;
    this.text ||= hasText;
    if (loud) {
      this.start ??= at;
      this.lastLoud = at;
      this.ms += step;
      this.wasPlaying ||= playing;
    } else if (!this.text && this.start !== null && at - this.lastLoud > 1000) {
      this.start = null;
      this.ms = 0;
      this.wasPlaying = false;
    }
  }
  /** null until text has arrived. */
  get firstAt() {
    return this.text ? this.start : null;
  }
  get heardMs() {
    return this.text ? Math.round(this.ms) : 0;
  }
  get playing() {
    return this.text && this.wasPlaying;
  }
}

export async function runConversation(rig: CheckRig, step: CheckStep): Promise<CheckResult> {
  const { ctx, audio } = rig;
  let status = "idle" as LiveStatus;
  let ended: LiveEnd | null = null;
  let refused: string | null = null;
  let reply = "";
  let call: string | null = null;
  let mic: AudioNode | null = null;
  const streams: ReturnType<typeof steadyStream>[] = [];
  const steady = () => {
    const s = steadyStream(ctx);
    streams.push(s);
    return s;
  };
  let pc: RTCPeerConnection | null = null;
  let analyser: AnalyserNode | null = null;
  const samples = new Float32Array(1024);

  // Between calls the element plays silence instead of stopping: Safari lets only an element that
  // a tap has started go on, and here one tap starts all calls.
  const idle = steady().stream;
  const client = new LiveClient({
    audio: {
      play: () => audio.play(),
      pause: () => {},
      get paused() {
        return audio.paused;
      },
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
    silence: () => steady().stream.getAudioTracks()[0] ?? null,
    getUserMedia: async () => {
      const s = steady();
      mic = s.node;
      return s.stream;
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
      call = res.headers.get("x-check-call");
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
      const heard = new HeardAnswer();
      const time0 = audio.currentTime;
      const limit = spokenAt + 25_000;
      let answered = false;
      while (!ended && performance.now() < limit) {
        await sleep(25);
        const isLoud = await loud();
        heard.push(
          performance.now(),
          isLoud && !audio.muted,
          reply !== "",
          !audio.paused && !audio.muted && audio.volume > 0 && audio.currentTime > time0,
        );
        if ((status as LiveStatus) === "speaking") answered = true;
        else if (answered && heard.firstAt !== null) break;
      }
      await until(() => FINISHED.test(reply.trim()), 1500); // the end of the text can come late
      const text = reply.trim();
      // Below zero when the answer began before the question had ended; that is a fault.
      const firstSoundMs = heard.firstAt === null ? null : Math.round(heard.firstAt - spokenAt);
      const turn: CheckTurn = {
        firstSoundMs,
        heardMs: heard.heardMs,
        chars: text.length,
        playing: heard.playing,
        complete:
          FINISHED.test(text) &&
          heard.heardMs >= text.length * MS_PER_CHAR &&
          (firstSoundMs ?? -1) >= 0,
      };
      turns.push(turn);
      if (turn.firstSoundMs === null) break;
    }
  }
  const end = ended ?? "finished";
  client.end();
  rig.onClient(null);
  for (const s of streams) s.release();
  const cut = call && turns.length ? await rig.cutAnswers(call) : null;
  return {
    stage: step.stage,
    engine: step.engine,
    mode: step.mode,
    refused,
    connectMs,
    end,
    turns,
    expected: step.clips.length,
    cut,
  };
}
