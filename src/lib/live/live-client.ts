/**
 * The page's side of a live voice call (POST /api/live). Successor of useOpenAIRealtime.ts.
 *
 * The microphone and the reply are WebRTC media tracks; the reply plays through an <audio>
 * element. The server starts, charges and ends the call and sends the transcript; the page ends it
 * by closing the stream. No React here, so it can be tested with stand-ins.
 *
 *   tap mode      the microphone is open from the tap until the answer begins, or a second tap
 *   hands-free    the microphone stays open until the call ends
 */
import { VOICE_LINES, type LiveEnd } from "./live-lines";

export type LiveStatus = "idle" | "connecting" | "listening" | "thinking" | "speaking" | "waiting";
export type LiveMode = "tap" | "handsfree";

export type LiveClientDeps = {
  /** fetch with the consent rule and the signed-in token (aiFetch). */
  request(body: string, signal: AbortSignal): Promise<Response>;
  /** A silent audio track (from the shared AudioContext); sent while the microphone is closed. */
  silence(): MediaStreamTrack | null;
  audio: Pick<HTMLAudioElement, "play" | "pause" | "muted"> & { srcObject: MediaProvider | null };
  /** The answer is shown but not heard (voice replies off, quiet hours). */
  quiet?(): boolean;
  getUserMedia(c: MediaStreamConstraints): Promise<MediaStream>;
  createPeer(): RTCPeerConnection;
  onStatus(s: LiveStatus): void;
  onText(who: "user" | "assistant", delta: string): void;
  /** One finished thing the user said (for sounds, timers and other actions). */
  onUserTurn(text: string): void;
  onCrisis(): void;
  /** The call is over; `line` is what to tell the user, null when there is nothing to say. */
  onEnd(end: LiveEnd, line: string | null): void;
};

/** Longest wait from the tap to a connected call. */
export const CONNECT_TIMEOUT_MS = 15_000;
/** Tap mode: nothing was said for this long after the call was ready. */
export const NO_SPEECH_MS = 10_000;
/** Tap mode: the call is kept this long after an answer, so the next tap needs no new connection. */
export const KEEP_OPEN_MS = 12_000;
/** The answer is over when its sound has been quiet for this long. */
export const REPLY_QUIET_MS = 900;
/** After a tap into an answer: what is left of it is over when it has been quiet for this long. */
const OLD_QUIET_MS = 600;
/** Text that arrives this soon after an answer, or after a tap into it, still belongs to it. */
const OLD_TEXT_MS = 2000;
const POLL_MS = 150;
const QUIET_LEVEL = 0.003;
const VOICE_LEVEL = 0.01;

const MIC: MediaStreamConstraints = {
  audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
};

type ServerEvent = {
  t: string;
  sdp?: string;
  who?: "user" | "assistant";
  d?: string;
  reason?: LiveEnd;
};

export class LiveClient {
  status: LiveStatus = "idle";
  private mode: LiveMode = "tap";
  private pc: RTCPeerConnection | null = null;
  private dc: RTCDataChannel | null = null;
  private sender: RTCRtpSender | null = null;
  private mic: MediaStream | null = null;
  private silent: MediaStreamTrack | null = null;
  private stream: AbortController | null = null;
  private timers = new Set<ReturnType<typeof setTimeout>>();
  private poll: ReturnType<typeof setInterval> | null = null;
  private epoch = 0;
  private ready = false;
  /** The server will end the call for this reason as soon as the current answer is finished. */
  private closing: LiveEnd | null = null;
  private userText = "";
  private lastSoundAt = 0;
  private replyStarted = false;
  /** What is left of an answer the user has tapped into; it is muted until it has gone quiet. */
  private old: { loudAt: number } | null = null;
  private oldTextUntil = 0;
  private loudPolls = 0;
  private noSpeech: ReturnType<typeof setTimeout> | null = null;
  private keepOpen: ReturnType<typeof setTimeout> | null = null;

  constructor(private readonly d: LiveClientDeps) {}

  get active(): boolean {
    return this.pc !== null || this.status === "connecting";
  }
  get micOpen(): boolean {
    return this.mic !== null;
  }

  /** Call directly inside the tap: the microphone and the sound output need the gesture. */
  async start(mode: LiveMode, body: Record<string, unknown>): Promise<void> {
    if (this.active) return;
    const epoch = ++this.epoch;
    const mine = () => epoch === this.epoch;
    this.mode = mode;
    this.ready = false;
    this.closing = null;
    this.userText = "";
    this.replyStarted = false;
    this.old = null;
    this.oldTextUntil = 0;
    this.set("connecting");
    this.d.audio.muted = this.d.quiet?.() ?? false;
    const micP = this.d.getUserMedia(MIC); // before any await
    this.silent = this.d.silence();
    this.after(CONNECT_TIMEOUT_MS, () => this.finish("connect"));
    let mic: MediaStream;
    try {
      mic = await micP;
    } catch (e) {
      const name = (e as { name?: string } | null)?.name;
      const denied = name === "NotAllowedError" || name === "SecurityError";
      if (mine()) this.finish(denied ? "mic_denied" : "mic_failed");
      return;
    }
    if (!mine()) return stopAll(mic);
    this.takeMic(mic);
    try {
      const pc = this.d.createPeer();
      this.pc = pc;
      pc.addEventListener("track", (e) => {
        if (!mine()) return;
        this.d.audio.srcObject = e.streams[0] ?? new MediaStream([e.track]);
        void Promise.resolve(this.d.audio.play()).catch(() => undefined);
      });
      pc.addEventListener("connectionstatechange", () => {
        if (!mine()) return;
        if (pc.connectionState === "connected") this.maybeReady();
        else if (pc.connectionState === "failed") this.finish("network");
        else if (pc.connectionState === "disconnected")
          this.after(4000, () => {
            if (this.pc === pc && pc.connectionState !== "connected") this.finish("network");
          });
      });
      this.sender = pc.addTrack(mic.getAudioTracks()[0], mic);
      this.dc = pc.createDataChannel("oai-events");
      await pc.setLocalDescription(await pc.createOffer());
      await gathered(pc);
      if (!mine()) return;
      const stream = new AbortController();
      this.stream = stream;
      const res = await this.d.request(
        JSON.stringify({ ...body, sdp: pc.localDescription?.sdp }),
        stream.signal,
      );
      if (!mine()) return;
      if (!res.ok || !res.body) {
        const b = (await res.json().catch(() => ({}))) as { code?: string; error?: string };
        if (!mine()) return;
        this.finish(b.code === "voice_minutes" ? "minutes" : "refused", refusalLine(res, b));
        return;
      }
      await this.read(res.body, pc, mine);
      if (mine()) this.finish("network"); // the server's stream ended without saying so
    } catch {
      if (mine()) this.finish(this.ready ? "network" : "connect");
    }
  }

  /** A tap while a call is open. */
  async tap(): Promise<void> {
    if (this.mode === "handsfree" || this.status === "connecting") return this.finish("user");
    if (this.micOpen) {
      // "I have finished": the silence that follows lets the model answer.
      this.closeMic();
      if (this.status === "listening") this.set("thinking");
      return;
    }
    if (this.closing) return;
    // Talk again, or talk over the answer: it falls silent at once. Only the old answer: the
    // sound is back as soon as that is over, so the first words of the next one are heard.
    const epoch = this.epoch;
    this.clear("keepOpen");
    this.oldTextUntil = Date.now() + OLD_TEXT_MS;
    if (this.status !== "waiting") {
      this.d.audio.muted = true;
      this.old = { loudAt: Date.now() };
      this.command({ type: "response.cancel" });
      this.command({ type: "output_audio_buffer.clear" });
    }
    this.replyStarted = false;
    let mic: MediaStream;
    try {
      mic = await this.d.getUserMedia(MIC);
    } catch {
      if (epoch === this.epoch) this.finish("mic_failed");
      return;
    }
    if (epoch !== this.epoch || !this.sender) return stopAll(mic);
    this.takeMic(mic);
    try {
      await this.sender.replaceTrack(mic.getAudioTracks()[0]);
    } catch {
      return this.finish("mic_failed");
    }
    if (epoch !== this.epoch) return;
    this.set("listening");
    this.waitForSpeech();
  }

  end(why: LiveEnd = "user"): void {
    if (this.active) this.finish(why);
  }

  // ── inside ─────────────────────────────────────────────────────────

  private async read(body: ReadableStream<Uint8Array>, pc: RTCPeerConnection, mine: () => boolean) {
    const reader = body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    for (;;) {
      const { done, value } = await reader.read();
      if (done || !mine()) return;
      buffer += decoder.decode(value, { stream: true });
      let nl: number;
      while ((nl = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, nl);
        buffer = buffer.slice(nl + 1);
        if (!line) continue;
        await this.event(JSON.parse(line) as ServerEvent, pc);
        if (!mine()) return;
      }
    }
  }

  private async event(e: ServerEvent, pc: RTCPeerConnection) {
    if (e.t === "answer") await pc.setRemoteDescription({ type: "answer", sdp: e.sdp ?? "" });
    else if (e.t === "ready") {
      this.ready = true;
      this.maybeReady();
    } else if (e.t === "text" && e.who && e.d) this.text(e.who, e.d);
    else if (e.t === "crisis") {
      this.d.audio.muted = true;
      this.d.onCrisis();
      this.finish("crisis");
    } else if (e.t === "closing") {
      this.closing = e.reason ?? "provider";
      this.closeMic();
      // Between two answers there is nothing to finish.
      if (this.status !== "speaking" && this.status !== "thinking") this.finish(this.closing);
    } else if (e.t === "end") this.finish(e.reason ?? "provider");
  }

  private maybeReady() {
    if (!this.ready || this.pc?.connectionState !== "connected" || this.status !== "connecting")
      return;
    this.clearTimers();
    this.set("listening");
    this.waitForSpeech();
    this.poll = setInterval(() => void this.measure(), POLL_MS);
  }

  private text(who: "user" | "assistant", d: string) {
    this.clear("noSpeech");
    this.d.onText(who, d);
    if (who === "user") {
      this.userText += d;
      return;
    }
    if (this.replyStarted) return;
    if (Date.now() < this.oldTextUntil && !this.userText) return;
    this.beginReply();
    this.lastSoundAt = Date.now() + 1500; // the first words can arrive before their sound
  }

  /** An answer has begun: its text or its sound is here, whichever comes first. */
  private beginReply() {
    this.replyStarted = true;
    this.lastSoundAt = Date.now();
    this.old = null;
    this.d.audio.muted = this.d.quiet?.() ?? false;
    this.userTurn();
    if (this.mode === "tap") this.closeMic();
    this.clear("noSpeech");
    this.clear("keepOpen");
    this.set("speaking");
  }

  private userTurn() {
    const said = this.userText.trim();
    this.userText = "";
    if (said) this.d.onUserTurn(said);
  }

  /** How loud the reply is right now, from the connection itself. */
  private async measure() {
    const pc = this.pc;
    if (!pc) return;
    let level = 0;
    try {
      (await pc.getStats()).forEach((s) => {
        const r = s as { type: string; kind?: string; audioLevel?: number };
        if (r.type === "inbound-rtp" && r.kind === "audio")
          level = Math.max(level, r.audioLevel ?? 0);
      });
    } catch {
      return;
    }
    if (pc !== this.pc) return;
    const now = Date.now();
    if (level > QUIET_LEVEL) this.lastSoundAt = Math.max(this.lastSoundAt, now);
    if (this.old) {
      if (level > QUIET_LEVEL) this.old.loudAt = now;
      else if (now - this.old.loudAt >= OLD_QUIET_MS) {
        this.old = null;
        this.d.audio.muted = this.d.quiet?.() ?? false;
      }
      return;
    }
    if (this.status === "listening" || this.status === "thinking") {
      this.loudPolls = level > VOICE_LEVEL ? this.loudPolls + 1 : 0;
      if (this.loudPolls >= 2) this.beginReply();
      return;
    }
    if (this.status !== "speaking" || now - this.lastSoundAt <= REPLY_QUIET_MS) return;
    this.replyStarted = false;
    this.oldTextUntil = now + OLD_TEXT_MS;
    this.loudPolls = 0;
    this.userTurn(); // its text can arrive after the answer has begun
    if (this.closing) return this.finish(this.closing);
    if (this.mode === "handsfree" || this.micOpen) return this.set("listening");
    this.set("waiting");
    this.clear("keepOpen");
    this.keepOpen = this.after(KEEP_OPEN_MS, () => this.finish("quiet"));
  }

  private waitForSpeech() {
    if (this.mode !== "tap") return;
    this.clear("noSpeech");
    this.noSpeech = this.after(NO_SPEECH_MS, () => this.finish("no_speech"));
  }

  private takeMic(mic: MediaStream) {
    this.mic = mic;
    for (const t of mic.getTracks()) {
      const lost = () => {
        if (this.mic === mic) this.finish("mic_lost");
      };
      t.addEventListener("ended", lost);
      // iOS mutes the track for a phone call or Siri. A short mute at the start is normal.
      t.addEventListener("mute", () =>
        this.after(2500, () => {
          if (t.muted) lost();
        }),
      );
    }
  }

  /** Stops the microphone itself (the recording indicator goes off) and sends silence instead. */
  private closeMic() {
    const mic = this.mic;
    if (!mic) return;
    this.mic = null;
    void this.sender?.replaceTrack(this.silent).catch(() => undefined);
    stopAll(mic);
  }

  private command(event: Record<string, unknown>) {
    try {
      if (this.dc?.readyState === "open") this.dc.send(JSON.stringify(event));
    } catch {
      /* the server ends the call in any case */
    }
  }

  private finish(end: LiveEnd, line: string | null = VOICE_LINES[end] ?? null) {
    if (this.status === "idle" && !this.pc) return;
    this.epoch++;
    this.clearTimers();
    if (this.poll) clearInterval(this.poll);
    this.poll = null;
    const said = this.userText.trim();
    this.userText = "";
    const mic = this.mic;
    this.mic = null;
    if (mic) stopAll(mic);
    this.silent?.stop();
    this.silent = null;
    this.stream?.abort();
    this.stream = null;
    try {
      this.dc?.close();
      this.pc?.close();
    } catch {
      /* closed already */
    }
    this.dc = null;
    this.pc = null;
    this.sender = null;
    this.d.audio.pause();
    this.d.audio.srcObject = null;
    this.set("idle");
    if (said && end !== "crisis") this.d.onUserTurn(said);
    this.d.onEnd(end, line);
  }

  private set(s: LiveStatus) {
    if (this.status === s) return;
    this.status = s;
    this.d.onStatus(s);
  }
  private after(ms: number, fn: () => void) {
    const h = setTimeout(() => {
      this.timers.delete(h);
      fn();
    }, ms);
    this.timers.add(h);
    return h;
  }
  private clear(which: "noSpeech" | "keepOpen") {
    const h = this[which];
    if (h === null) return;
    clearTimeout(h);
    this.timers.delete(h);
    this[which] = null;
  }
  private clearTimers() {
    for (const h of this.timers) clearTimeout(h);
    this.timers.clear();
    this.noSpeech = this.keepOpen = null;
  }
}

function stopAll(s: MediaStream): void {
  for (const t of s.getTracks()) t.stop();
}

/**
 * The offer is sent once, so it waits for the network candidates, but not long: the voice service
 * has a public address, and finds the phone from the phone's own first packet.
 */
function gathered(pc: RTCPeerConnection): Promise<void> {
  if (pc.iceGatheringState === "complete") return Promise.resolve();
  return new Promise((resolve) => {
    const t = setTimeout(resolve, 500);
    pc.addEventListener("icegatheringstatechange", () => {
      if (pc.iceGatheringState !== "complete") return;
      clearTimeout(t);
      resolve();
    });
  });
}

function refusalLine(res: Response, b: { code?: string; error?: string }): string | null {
  if (b.code === "crisis") return null;
  if (b.code === "voice_minutes") return b.error ?? VOICE_LINES.minutes ?? null;
  if (res.status === 429) return "Please wait a moment before you talk again.";
  if (res.status === 401) return "Please sign in again to talk.";
  if (res.status === 403)
    return "Talking needs your permission to use AI. Turn it on in Profile, Privacy.";
  return VOICE_LINES.refused ?? null;
}
