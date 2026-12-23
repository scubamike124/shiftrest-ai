// On-device speech recognition through the RestPilotRecognition Capacitor plugin that iOS build 10
// already contains (NSSpeechRecognitionUsageDescription is in its Info.plist). Ported from the
// StoreKit candidate line (codex/storekit-cutover, commit 73a18d1) WITHOUT its StoreKit parts and
// WITHOUT its hands-free use: the page opts in per tap (see useCompanionMic) and only behind the
// default-OFF flag in native-stt-flag.ts. The plugin has never run on a device, so every failure
// before recording starts hands the tap to the network /api/stt path (start() returns "fallback"),
// and any fault is reported through `onFault` so the page keeps using the network path afterwards.
import { ENDPOINT_DEFAULTS, Endpointer } from "./endpointing";
import type { MicState, MicStopMeta } from "./useMicRecorder";
import { voiceTiming } from "../companion/voice-timing";

type Bridge = {
  getPlatform(): string;
  PluginHeaders: { name: string }[];
  nativePromise(plugin: string, method: string, options: object): Promise<unknown>;
};
export type Recognizer = <T>(method: string, options: object) => Promise<T>;
/** Where a native fault happened: before recording started, or once audio was being captured. */
export type NativeFaultStage = "prepare" | "begin" | "capture" | "finish";

export function appleSpeech(): Recognizer | null {
  if (
    typeof window === "undefined" ||
    location.origin !== "https://restpilotai.com" ||
    window.self !== window.top ||
    !navigator.userAgent.includes("RestPilotApp/")
  )
    return null;
  const cap = (window as unknown as { Capacitor?: Bridge }).Capacitor;
  const plugin = "RestPilotRecognition";
  if (
    typeof window.crypto?.randomUUID !== "function" ||
    !cap?.nativePromise ||
    cap.getPlatform?.() !== "ios" ||
    !cap.PluginHeaders?.some((h) => h.name === plugin)
  )
    return null;
  return <T>(method: string, options: object) =>
    cap.nativePromise(plugin, method, options) as Promise<T>;
}

type Capture = {
  id: string;
  endpoint: Endpointer;
  result: (blob: null, meta: MicStopMeta) => void;
  poll?: ReturnType<typeof setTimeout>;
  watchdog?: ReturnType<typeof setTimeout>;
  lastUpdate: number;
  partial: string;
};
type Frame = { rms: number; ms: number };
export class LocalMic {
  private turn?: Capture;
  state: MicState = "idle";
  constructor(
    private call: Recognizer,
    private allowed: () => boolean,
    private update: (state: MicState, level: number) => void,
    private now = () => performance.now(),
    private onFault: (stage: NativeFaultStage) => void = () => {},
  ) {}
  private timeout(t: Capture, stage: NativeFaultStage) {
    if (this.turn !== t) return;
    this.cancel("error");
    this.fault(stage);
  }
  private fault(stage: NativeFaultStage) {
    try {
      this.onFault(stage);
    } catch {
      /* a broken listener must not break voice */
    }
  }
  private change(state: MicState, level = 0) {
    this.state = state;
    this.update(state, level);
  }
  private clear(t: Capture) {
    clearTimeout(t.poll);
    clearTimeout(t.watchdog);
    this.turn = undefined;
    t.partial = "";
  }
  cancel(state: MicState = "idle") {
    const t = this.turn;
    if (t) {
      this.clear(t);
      void this.call("discard", { id: t.id }).catch(() => {});
    }
    this.change(state);
  }
  private valid(t: Capture) {
    if (this.turn !== t) return false;
    if (this.allowed()) return true;
    this.cancel();
    return false;
  }
  async start(result: Capture["result"], locale: string) {
    if (this.turn || !this.allowed()) return;
    const t: Capture = {
      id: crypto.randomUUID(),
      result,
      partial: "",
      lastUpdate: 0,
      endpoint: new Endpointer(
        {
          ...ENDPOINT_DEFAULTS,
          silenceMs: 2200,
          threshold: 0.012,
          noSpeechMs: 10000,
          maxMs: 15000,
        },
        this.now(),
      ),
    };
    this.turn = t;
    this.change("requesting");
    t.watchdog = setTimeout(() => this.timeout(t, "prepare"), 60000);
    let stage: NativeFaultStage = "prepare";
    try {
      const { available, retry } = await this.call<{ available: boolean; retry?: boolean }>(
        "prepare",
        { locale },
      );
      if (!this.valid(t)) return;
      if (retry) return this.cancel("error");
      if (!available) {
        this.cancel();
        return "fallback" as const;
      }
      stage = "begin";
      clearTimeout(t.watchdog);
      t.watchdog = setTimeout(() => this.timeout(t, "begin"), 3000);
      await this.call("begin", { id: t.id, locale });
      if (!this.valid(t)) {
        void this.call("discard", { id: t.id }).catch(() => {});
        return;
      }
      clearTimeout(t.watchdog);
      t.watchdog = setTimeout(() => this.timeout(t, "capture"), 17000);
      t.endpoint = new Endpointer(
        {
          ...ENDPOINT_DEFAULTS,
          silenceMs: 2200,
          threshold: 0.012,
          noSpeechMs: 10000,
          maxMs: 15000,
        },
        this.now(),
      );
      this.change("listening");
      this.schedule(t);
    } catch {
      if (this.turn !== t) return;
      // Nothing was recorded yet: let the caller start the network path for this same tap.
      this.cancel();
      this.fault(stage);
      return "fallback" as const;
    }
  }
  private schedule(t: Capture) {
    t.poll = setTimeout(() => void this.read(t), 80);
  }
  private async read(t: Capture) {
    if (!this.valid(t) || this.state !== "listening") return;
    try {
      const { frames, partial } = await this.call<{ frames: Frame[]; partial: string }>("poll", {
        id: t.id,
      });
      if (!this.valid(t) || this.state !== "listening") return;
      if (typeof partial !== "string" || !Array.isArray(frames)) throw Error();
      const now = this.now();
      if (partial !== t.partial) {
        t.partial = partial;
        t.lastUpdate = now;
      }
      let end = null,
        level = 0;
      for (const { rms, ms } of frames) {
        if (!Number.isFinite(rms) || rms < 0 || !Number.isFinite(ms) || ms <= 0) throw Error();
        level = Math.max(level, rms);
        end = t.endpoint.push(rms, now, ms).end;
      }
      if (end === "max_length") return this.cancel("error");
      if (end === "no_speech" && !partial) return await this.stop("no_speech");
      // A recently revised transcript can mean quiet speech below the RMS floor.
      if (end && now - t.lastUpdate >= t.endpoint.windowMs()) return await this.stop("silence");
      this.change("listening", Math.min(1, level * 6));
      this.schedule(t);
    } catch {
      if (this.turn === t && this.state === "listening") {
        this.cancel("error");
        this.fault("capture");
      }
    }
  }
  async stop(reason: "manual" | "silence" | "no_speech" = "manual") {
    const t = this.turn;
    if (!t || !this.valid(t) || this.state !== "listening") return;
    clearTimeout(t.poll);
    this.change("encoding");
    const stopped = this.now();
    const end = t.endpoint.hasVoice ? t.endpoint.lastVoiceAt : stopped;
    voiceTiming.beginTurn("tap", end);
    voiceTiming.annotate({ endReason: reason });
    voiceTiming.mark("recorder_stopped", stopped);
    voiceTiming.mark("stt_request_start", stopped);
    try {
      const reply =
        reason === "no_speech"
          ? (await this.call("discard", { id: t.id }), { text: "" })
          : await this.call<{ text: string }>("finish", { id: t.id });
      if (!this.valid(t)) return;
      const text = reply.text.trim();
      voiceTiming.mark("stt_response", this.now());
      this.clear(t);
      this.change("idle");
      t.result(null, { heardVoice: !!text, reason, localText: text });
    } catch {
      if (this.turn === t) {
        this.cancel("error");
        this.fault("finish");
      }
    }
  }
}
