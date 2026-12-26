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
import type { HeldSpeech } from "./held-speech";
import { VOICE_LINES, type LiveEnd } from "./live-lines";

export type LiveStatus = "idle" | "connecting" | "listening" | "thinking" | "speaking" | "waiting";
export type LiveMode = "tap" | "handsfree";

export type AnswerNumbers = {
  /** End of the user's words to the first sound of the answer, to about 150 ms; null when not known. */
  firstSoundMs: number | null;
  heardMs: number;
  chars: number;
  /** The text ended with its sentence and was heard as long as speech of that length needs. */
  complete: boolean;
};

/** From the tap to the talk. "sent": asked the server; "answer": its answer; "media": connected. */
export type LiveStep =
  | "mic"
  | "recording"
  | "sent"
  | "head"
  | "answer"
  | "ready"
  | "media"
  | "live";

/**
 * What is certain about the microphone. "hearing": sound has come out of it, and what is said now is kept or
 * sent. "waiting": it is open, and nothing shows yet that it works. "nothing": the same for so long that the
 * page says what else can be done. "off": neither, for example while an answer is spoken.
 */
export type MicView = "off" | "waiting" | "nothing" | "hearing";

export type LiveClientDeps = {
  /** fetch with the consent rule and the signed-in token (aiFetch). */
  request(body: string, signal: AbortSignal): Promise<Response>;
  /** A silent audio track (from the shared AudioContext); sent while the microphone is closed. */
  silence(): MediaStreamTrack | null;
  audio: Pick<HTMLAudioElement, "play" | "pause" | "paused" | "muted"> & {
    srcObject: MediaProvider | null;
  };
  /** The answer is shown but not heard (voice replies off, quiet hours). */
  quiet?(): boolean;
  getUserMedia(c: MediaStreamConstraints): Promise<MediaStream>;
  createPeer(): RTCPeerConnection;
  /** The microphone was allowed on this device before: the connection need not wait for it. */
  micKnown?(): boolean;
  /** Keeps what is said until the talk is connected (held-speech.ts). */
  hold?(mic: MediaStream, onRecording: () => void): HeldSpeech | null;
  /** Tells when the first real sound comes out of the microphone (held-speech.ts); returns how to stop. */
  hears?(mic: MediaStream, onSound: () => void): (() => void) | null;
  /** Can the page listen into sound right now? Without that, zeros say nothing about the microphone. */
  listens?(): boolean;
  /** Tries to make it possible again, for a moment. */
  wake?(): Promise<boolean>;
  /** The one thing the page may show about the microphone; "listening" and red only for "hearing". */
  onMic?(mic: MicView): void;
  /** How often a connection that fails before the talk has begun is made again, with the same words. */
  retries?: number;
  /** That connection is given up; the next one follows at once. */
  onRetry?(end: LiveEnd): void;
  /** A step on the way to the talk is done. */
  onStep?(step: LiveStep): void;
  /** The talk begins with words that were kept: this long they were on the device. */
  onHeld?(ms: number): void;
  /** How long the server's own steps took, in its own names. */
  onServerSteps?(ms: Record<string, number>): void;
  onStatus(s: LiveStatus): void;
  onText(who: "user" | "assistant", delta: string): void;
  /** A typed message the voice service has not taken: the page answers it as text. */
  onUnanswered(text: string): void;
  /** One finished thing the user said (for sounds, timers and other actions). */
  onUserTurn(text: string): void;
  onCrisis(): void;
  /** The numbers of one answer that has ended. */
  onAnswer?(a: AnswerNumbers): void;
  /**
   * The call is over; `line` is what to tell the user, null when there is nothing to say. `idle`: no answer
   * was on its way.
   */
  onEnd(end: LiveEnd, line: string | null, idle: boolean): void;
};

/** Longest wait from the open microphone to a connected call. */
export const CONNECT_TIMEOUT_MS = 15_000;
/** The same for the connection that is made again after a failure. */
const AGAIN_TIMEOUT_MS = 12_000;
/** The voice service has answered, and the sound is still not connected: something is wrong with this one. */
const MEDIA_TIMEOUT_MS = 5000;
/** A connection that was prepared before the tap is used for this long. */
const SPARE_MS = 10 * 60_000;
/** Somebody who is still speaking when an answer begins is listened to for this long. */
const REST_MS = 10_000;
/** An open microphone gives nothing but zeros: this is said after the first, and it is opened again after the second. */
const SILENT_MS = [1500, 3000];
/** Then it is given up after this long, in all, when the phone says itself that the microphone is muted. */
const MUTED_MS = 8000;
/** A second tap this soon after the beginning is an accident. */
const ACCIDENT_MS = 1000;
/** Tap mode: nothing was said for this long after the call was ready. */
export const NO_SPEECH_MS = 10_000;
/** Tap mode: the call is kept this long after an answer, so the next tap needs no new connection. */
export const KEEP_OPEN_MS = 12_000;
/** The answer is over when its sound has been quiet for this long. */
export const REPLY_QUIET_MS = 900;
/**
 * After a tap into an answer it stays silent until the user has been speaking for this long (the
 * voice service stops it by itself then). Whether it has ended cannot be measured: browsers report
 * no level for a muted sound. OLD_MAX_MS is for a browser that cannot tell whether the user speaks.
 */
const OLD_SPOKEN_MS = 800;
const OLD_MAX_MS = 4000;
/** Text that arrives this soon after an answer, or after a tap into it, still belongs to it. */
const OLD_TEXT_MS = 2000;
const POLL_MS = 150;
/** A pause of the sound this soon after the microphone has opened or closed comes from that. */
const MIC_CHANGE_MS = 1500;
/** Nobody has spoken into a microphone, and been understood, this soon after it was opened. */
const LATE_TEXT_MS = 1500;
/** A typed message must be taken by the voice service this fast. */
const TYPED_MS = 5000;
/** An answer that was cancelled for it is over by then, whether the service has said so or not. */
const CANCEL_MS = 1000;
/** Fast speech. The first answer on an iPhone took 45 ms a character, heard to its end. */
export const MS_PER_CHAR = 38;
const QUIET_LEVEL = 0.003;
const VOICE_LEVEL = 0.01;
/** Sound that lasts for this many polls is an answer; less can be a short "mm-hm". */
const ANSWER_POLLS = 4;
/** Text of this length is an answer; a shorter one is looked at again after SHORT_TEXT_MS. */
const ANSWER_CHARS = 12;
const SHORT_TEXT_MS = 500;
/** Said while the user is still speaking; not an answer, the microphone stays open. */
const LISTENING_SOUND = /^(m+[- ]?h?m+|uh[- ]?huh|hm+|right|ok|okay|i see|go on)[.,!…\s]*$/i;

const MIC: MediaStreamConstraints = {
  audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
};

type ServerEvent = {
  t: string;
  sdp?: string;
  ms?: Record<string, number>;
  who?: "user" | "assistant";
  d?: string;
  /** Typed, not spoken: the page shows it already. */
  typed?: boolean;
  reason?: LiveEnd;
};

/** After these a typed message that was not taken is not sent again: somebody has decided so. */
const NOT_AGAIN = new Set<string>([
  "user",
  "crisis",
  "consent",
  "access",
  "hidden",
  "refused",
  "elsewhere",
]);

/** Failures of the connection itself; another one may do better. */
const AGAIN = new Set<string>(["connect", "network", "provider"]);

type Peer = { pc: RTCPeerConnection; dc: RTCDataChannel; sender: RTCRtpSender | null };

/** `stale`: text of the answer before it may still arrive. */
type Typed = { text: string; asked: boolean; stale: boolean };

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
  private body: () => Record<string, unknown> = () => ({});
  /** The server has said what has become of this connection. Without that another one is not made by itself. */
  private answeredFor = false;
  /** Which connection of this talk it is. */
  private attempt = 0;
  private spare: (Peer & { at: number; gathered: Promise<void> }) | null = null;
  private held: HeldSpeech | null = null;
  private liveAt = 0;
  /** The phone has been asked for the microphone and has not answered. */
  private micPending = false;
  /** Counts the openings of the microphone: one that has been overtaken is stopped as soon as it is there. */
  private asked = 0;
  /** Real sound has come out of the open microphone, or the voice service has understood something. */
  private hearing = false;
  /** Whether it works cannot be seen here: the talk goes on, and the page does not say "listening". */
  private unsure = false;
  private hintTimer: ReturnType<typeof setTimeout> | null = null;
  private hint: "off" | "waiting" | "nothing" = "off";
  /** The phone has muted the open microphone. */
  private muted = false;
  private told: MicView = "off";
  private openedAt = 0;
  /** The track that `outgoing` names is on the connection. */
  private sending = false;
  private micTimer: ReturnType<typeof setTimeout> | null = null;
  private stopHearing: (() => void) | null = null;
  private ready = false;
  /** The server will end the call for this reason as soon as the current answer is finished. */
  private closing: LiveEnd | null = null;
  private userText = "";
  private lastSoundAt = 0;
  private replyStarted = false;
  /** What is left of an answer the user has tapped into; it is muted. */
  private old: { since: number; spokenAt: number | null } | null = null;
  private oldTextUntil = 0;
  /** Text of an answer that may be one, and when it began. */
  private early = "";
  private earlyAt = 0;
  private loudPolls = 0;
  private quietPolls = 0;
  private micChangedAt = 0;
  /** The voice service is making an answer; it tells so on the data channel. */
  private answering = false;
  /** An answer has begun and may still be sounding, also when the page has not heard it yet. */
  private sounding = false;
  /** A typed message on its way; `asked` once its answer has been asked for. */
  private typed: Typed | null = null;
  /** The one that the answer just begun seemed to be for. */
  private taken: Typed | null = null;
  /** For the numbers of an answer: when the user was last heard, and when the answer. */
  private ownAt: number | null = null;
  private soundAt: number | null = null;
  private soundEnd = 0;
  private heard = 0;
  private replyText = "";
  private noSpeech: ReturnType<typeof setTimeout> | null = null;
  private keepOpen: ReturnType<typeof setTimeout> | null = null;

  constructor(private readonly d: LiveClientDeps) {}

  get active(): boolean {
    return this.pc !== null || this.status === "connecting";
  }
  get micOpen(): boolean {
    return this.mic !== null;
  }

  /**
   * Before any tap: the page's half of a connection, so that the tap need not wait for it. It is not
   * connected to anything, asks nobody and costs nothing.
   */
  prepare(): void {
    if (this.active) return;
    this.dropSpare();
    try {
      const peer = this.peer(null);
      const gathering = (async () => {
        await peer.pc.setLocalDescription(await peer.pc.createOffer());
        await gathered(peer.pc);
      })();
      const spare = { ...peer, at: Date.now(), gathered: gathering };
      this.spare = spare;
      gathering.catch(() => {
        if (this.spare === spare) this.dropSpare();
      });
    } catch {
      this.spare = null; // the tap makes its own
    }
  }

  dropSpare(): void {
    const { spare } = this;
    this.spare = null;
    try {
      spare?.pc.close();
    } catch {
      /* closed already */
    }
  }

  /** Call directly inside the tap: the microphone and the sound output need the gesture. */
  async start(
    mode: LiveMode,
    body: Record<string, unknown> | (() => Record<string, unknown>),
  ): Promise<void> {
    if (this.active) return;
    const epoch = ++this.epoch;
    const mine = () => epoch === this.epoch;
    this.mode = mode;
    this.body = typeof body === "function" ? body : () => body;
    this.attempt = 0;
    this.liveAt = 0;
    this.closing = null;
    this.userText = "";
    this.replyStarted = false;
    this.old = null;
    this.early = "";
    this.loudPolls = this.quietPolls = 0;
    this.oldTextUntil = 0;
    this.typed = this.taken = null;
    this.set("connecting");
    this.d.audio.muted = this.d.quiet?.() ?? false;
    const micP = this.askMic(); // before any await
    this.silent = this.d.silence();
    // The iPhone may have to ask for the microphone first; then nothing else begins before the answer.
    const early = this.d.micKnown?.() ?? false;
    if (early) void this.connect();
    let mic: MediaStream | null;
    try {
      mic = await micP;
    } catch (e) {
      const name = (e as { name?: string } | null)?.name;
      const denied = name === "NotAllowedError" || name === "SecurityError";
      if (mine()) this.finish(denied ? "mic_denied" : "mic_failed");
      return;
    }
    if (!mic) return;
    this.d.onStep?.("mic");
    this.openMic(mic, true);
    if (!early) return this.connect();
    await this.attach();
  }

  /** The microphone, or null when it is not wanted any more: then it is off again. The last one asked for counts. */
  private async askMic(): Promise<MediaStream | null> {
    const n = ++this.asked;
    this.micPending = true;
    try {
      const mic = await this.d.getUserMedia(MIC);
      if (n === this.asked) return mic;
      stopAll(mic);
      return null;
    } catch (e) {
      if (n === this.asked) throw e;
      return null;
    } finally {
      if (n === this.asked) this.micPending = false;
    }
  }

  /** `keep`: what is said is kept until the talk is connected. */
  private openMic(mic: MediaStream, keep: boolean, again = false) {
    this.takeMic(mic);
    this.hearing = this.unsure = false;
    if (this.hintTimer === null) this.startHint();
    const heard = () => this.heardMic(mic);
    this.held = (keep && this.d.hold?.(mic, heard)) || null;
    if (!this.held && this.d.hears) this.stopHearing = this.d.hears(mic, heard);
    if (!this.held && !this.stopHearing) this.trustTrack(mic);
    else if (!this.listens())
      void this.d.wake?.().then((awake) => {
        if (!awake && this.mic === mic && !this.hearing) this.trustTrack(mic);
      });
    if (this.unsure) return;
    const wait = (ms: number, fn: () => void) => {
      this.micTimer = setTimeout(() => {
        if (this.mic !== mic || this.hearing) return;
        if ((this.held || this.stopHearing) && !this.listens()) this.trustTrack(mic);
        if (!this.unsure) fn();
      }, ms);
    };
    // Some microphones give exact zeros until somebody speaks. As long as the phone does not call this one
    // muted, it only waits: the page says that it is starting, and the usual limits for silence end it.
    const muted = () => mic.getAudioTracks().some((t) => t.muted);
    if (again)
      return wait(MUTED_MS - SILENT_MS[1], () => {
        if (muted()) this.finish("mic_failed", VOICE_LINES.mic_silent);
        else if (this.mode === "tap") wait(NO_SPEECH_MS - MUTED_MS, () => this.finish("no_speech"));
      });
    wait(SILENT_MS[0], () => {
      this.doubt("waiting");
      wait(SILENT_MS[1] - SILENT_MS[0], () => void this.reopen(keep));
    });
  }

  private listens() {
    return this.d.listens?.() ?? true;
  }

  private heardMic(mic: MediaStream) {
    if (this.mic !== mic || this.hearing) return;
    this.stopWaiting();
    this.stopHint();
    this.hearing = true;
    this.unsure = false;
    this.d.onStep?.("recording");
    this.doubt("off");
    this.maybeReady();
  }

  /**
   * The page cannot listen into the sound (an old browser, or its sound output stands still after a phone
   * call): the microphone is sent as it is, and the phone says whether it is muted. That is no proof that it
   * works. The proof is a level the connection measures, or words the voice service has understood.
   */
  private trustTrack(mic: MediaStream) {
    this.stopHearing?.();
    this.stopHearing = null;
    const { held } = this;
    this.held = null;
    held?.release();
    if (held) this.sending = false; // until `attach` has put the microphone in its place
    const [track] = mic.getAudioTracks();
    const go = () => {
      if (this.mic !== mic || this.hearing || this.unsure) return;
      this.stopWaiting();
      this.unsure = true;
      this.doubt("waiting");
      this.maybeReady();
    };
    if (track?.muted) track.addEventListener("unmute", go);
    else go();
    if (held) void this.attach();
  }

  /** Worked out from what is the case, never from what happened last. */
  private view(): MicView {
    if (this.status !== "connecting" && this.status !== "listening") return "off";
    const arrives = this.held !== null || (this.ready && this.sending);
    if (this.mic && this.hearing && !this.muted && arrives) return "hearing";
    return this.mic || this.micPending ? this.hint : "off";
  }

  private tell() {
    const view = this.view();
    if (view === this.told) return;
    this.told = view;
    this.d.onMic?.(view);
  }

  private doubt(hint: "off" | "waiting" | "nothing") {
    this.hint = hint;
    this.tell();
  }

  private startHint() {
    this.stopHint();
    this.hintTimer = setTimeout(() => {
      this.hintTimer = null;
      if ((this.mic || this.micPending) && !this.hearing) this.doubt("nothing");
    }, NO_SPEECH_MS);
  }

  private stopHint() {
    if (this.hintTimer !== null) clearTimeout(this.hintTimer);
    this.hintTimer = null;
  }

  private stopWaiting() {
    if (this.micTimer !== null) clearTimeout(this.micTimer);
    this.micTimer = null;
    this.stopHearing?.();
    this.stopHearing = null;
  }

  /** Nothing but zeros: the microphone is opened once more. Nothing has been said into it. */
  private async reopen(keep: boolean) {
    const old = this.mic;
    this.mic = null;
    this.hearing = this.unsure = false;
    this.stopWaiting();
    this.held?.release();
    this.held = null;
    this.tell();
    if (old) stopAll(old);
    this.micTimer = setTimeout(() => this.finish("mic_failed"), MUTED_MS - SILENT_MS[1]);
    try {
      const mic = await this.askMic();
      if (!mic) return;
      this.stopWaiting();
      // In a talk that is connected already it is sent as it is: if only the page hears nothing, the voice
      // service does, and what it understands is the proof that the microphone works.
      this.openMic(mic, keep && !this.ready, true);
    } catch {
      return this.finish("mic_failed");
    }
    await this.attach();
  }

  /** Puts a track on the connection; a second time if it fails. */
  private async swap(track: MediaStreamTrack | null): Promise<boolean> {
    const { sender } = this;
    if (!sender) return false;
    for (let i = 0; i < 2; i++)
      try {
        await sender.replaceTrack(track);
        return true;
      } catch {
        /* once more */
      }
    return false;
  }

  /** The user's sound goes out on this connection. When that is not possible another one is made, once. */
  private async attach() {
    const { pc, sender } = this;
    if (!sender) return;
    this.sending = false;
    const track = this.outgoing();
    const done = await this.swap(track);
    if (this.pc !== pc || track !== this.outgoing()) return; // there is something newer
    if (done) {
      this.sending = true;
      this.tell();
      return this.maybeReady();
    }
    if (!this.connectAgain("connect")) this.finish("mic_failed");
  }

  /** The user's sound as it is sent: what was kept first, or the microphone, or silence. */
  private outgoing(): MediaStreamTrack | null {
    const { held, silent } = this;
    if (held) return held.track;
    // Nothing is said into a talk nobody watches over yet.
    if (this.d.hold && !this.ready && silent) return silent;
    return this.mic?.getAudioTracks()[0] ?? silent;
  }

  /** The page's half of a connection. Without a microphone yet, its place is kept. */
  private peer(mic: MediaStream | null): Peer {
    const pc = this.d.createPeer();
    const mine = () => this.pc === pc;
    pc.addEventListener("track", (e) => {
      if (!mine()) return;
      this.d.audio.srcObject = e.streams[0] ?? new MediaStream([e.track]);
      void Promise.resolve(this.d.audio.play()).catch(() => undefined);
    });
    pc.addEventListener("connectionstatechange", () => {
      if (!mine()) return;
      if (pc.connectionState === "connected") {
        if (this.status === "connecting") this.d.onStep?.("media");
        this.maybeReady();
      } else if (pc.connectionState === "failed") this.finish("network");
      else if (pc.connectionState === "disconnected")
        this.after(4000, () => {
          if (this.pc === pc && pc.connectionState !== "connected") this.finish("network");
        });
    });
    const sender = mic
      ? pc.addTrack(this.outgoing()!, mic)
      : pc.addTransceiver("audio", { direction: "sendrecv" }).sender;
    const dc = pc.createDataChannel("oai-events");
    dc.addEventListener("message", (e) => {
      if (mine()) this.serviceSays(String(e.data));
    });
    return { pc, dc, sender };
  }

  /** One connection of the talk: at the tap, and once more when it fails before anybody was heard. */
  private async connect(): Promise<void> {
    const n = ++this.attempt;
    const { epoch } = this;
    const mine = () => epoch === this.epoch && n === this.attempt;
    this.ready = this.sending = false;
    this.tell();
    this.answering = this.sounding = false;
    // Counted from here: the iPhone may have asked for the microphone first, and answering takes time.
    this.after(n > 1 ? AGAIN_TIMEOUT_MS : CONNECT_TIMEOUT_MS, () => {
      if (!mine() || this.status !== "connecting" || this.onlyMicMissing()) return;
      // Nobody knows whether the voice service has made a call: the user decides about another try.
      if (!this.answeredFor) this.attempt = Infinity;
      this.finish("connect");
    });
    this.answeredFor = false;
    try {
      const spare =
        n === 1 && this.spare && Date.now() - this.spare.at < SPARE_MS ? this.spare : null;
      if (spare) this.spare = null;
      else this.dropSpare();
      const { pc, dc, sender } = spare ?? this.peer(this.mic);
      this.pc = pc;
      this.dc = dc;
      this.sender = sender;
      if (spare) {
        await spare.gathered;
        if (!mine()) return;
        void this.attach();
      } else {
        this.sending = this.mic !== null;
        await pc.setLocalDescription(await pc.createOffer());
        await gathered(pc);
      }
      if (!mine()) return;
      const stream = new AbortController();
      this.stream = stream;
      this.d.onStep?.("sent");
      const res = await this.d.request(
        JSON.stringify({ ...this.body(), sdp: pc.localDescription?.sdp }),
        stream.signal,
      );
      if (!mine()) return;
      this.d.onStep?.("head");
      this.answeredFor = true;
      if (!res.ok || !res.body) {
        const b = (await res.json().catch(() => ({}))) as {
          code?: string;
          error?: string;
          retryable?: boolean;
        };
        if (!mine()) return;
        if (res.status >= 500 && b.retryable && this.connectAgain("refused")) return;
        const [end, line] = refusal(res.status, b);
        this.finish(end, line);
        return;
      }
      await this.read(res.body, pc, mine);
      if (mine()) this.finish("network"); // the server's stream ended without saying so
    } catch {
      if (mine()) this.finish(this.ready ? "network" : "connect");
    }
  }

  /** The talk has not begun: another connection, with the same microphone and the words kept so far. */
  private connectAgain(end: LiveEnd): boolean {
    if (this.status !== "connecting" || this.liveAt || this.attempt > (this.d.retries ?? 0))
      return false;
    if (this.mic ? this.mic.getTracks().some((t) => t.readyState === "ended") : !this.micPending)
      return false;
    this.clearTimers();
    this.hangUp();
    this.d.onRetry?.(end);
    void this.connect();
    return true;
  }

  /** A tap while a call is open. */
  async tap(): Promise<void> {
    // "I haven't heard anything yet, tap to try again": the microphone is opened anew, the talk stays.
    if (this.micPending) return; // it is being opened already
    if (this.view() === "nothing" && this.mic) {
      this.doubt("waiting");
      this.startHint();
      return this.reopen(!this.ready);
    }
    // The page has a button of its own to give up. A second tap out of impatience must not begin the wait anew.
    if (this.status === "connecting") return;
    if (this.status === "listening" && Date.now() - this.liveAt < ACCIDENT_MS) return;
    if (this.mode === "handsfree") return this.finish("user");
    if (this.micOpen && this.status !== "speaking") {
      // "I have finished": the silence that follows lets the model answer. What is still kept is sent first.
      this.closeMic(true);
      if (this.status === "listening") this.set("thinking");
      return;
    }
    if (this.closing) return;
    // Talk again, or talk over the answer: it falls silent at once. Only the old answer: the
    // sound is back before the next one, so that its first words are heard.
    this.closeMic();
    this.clear("keepOpen");
    this.oldTextUntil = Date.now() + OLD_TEXT_MS;
    if (this.status !== "waiting") {
      this.d.audio.muted = true;
      this.old = { since: Date.now(), spokenAt: null };
      this.command({ type: "response.cancel" });
      this.command({ type: "output_audio_buffer.clear" });
    }
    this.replyStarted = false;
    this.early = "";
    try {
      const mic = await this.askMic();
      if (!mic) return;
      // As at the beginning: "listening" only when sound comes from the microphone and goes out.
      this.set("connecting");
      this.openMic(mic, false);
    } catch {
      return this.finish("mic_failed");
    }
    await this.attach();
  }

  /**
   * A typed message in the running talk: it is answered by the same voice, and an answer that is being
   * spoken stops for it. False when this cannot be done now; the caller then answers it as text.
   */
  say(text: string): boolean {
    if (!this.ready || this.status === "connecting" || this.closing) return false;
    if (this.dc?.readyState !== "open") return false;
    this.clear("noSpeech");
    this.clear("keepOpen");
    if (this.mode === "tap") this.closeMic();
    if (this.replyStarted) this.answered();
    this.oldIsOver();
    this.replyStarted = false;
    this.early = this.userText = "";
    const typed: Typed = { text, asked: false, stale: this.answering || this.sounding };
    this.typed = typed;
    this.command({
      type: "conversation.item.create",
      item: {
        id: `typed_${crypto.randomUUID().replace(/-/g, "").slice(0, 20)}`,
        type: "message",
        role: "user",
        content: [{ type: "input_text", text }],
      },
    });
    // An answer is made faster than it is spoken: what is made already goes on sounding by itself.
    if (this.answering || this.sounding || this.status === "speaking")
      this.command({ type: "output_audio_buffer.clear" });
    if (this.answering) {
      this.command({ type: "response.cancel" });
      this.after(CANCEL_MS, () => this.askForAnswer(typed));
    } else this.askForAnswer(typed);
    this.after(TYPED_MS, () => {
      if (this.typed !== typed) return;
      this.typed = null;
      this.finish("user");
      this.d.onUnanswered(text);
    });
    this.set("thinking");
    return true;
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
    if (e.t === "answer") {
      this.d.onStep?.("answer");
      if (e.ms) this.d.onServerSteps?.(e.ms);
      await pc.setRemoteDescription({ type: "answer", sdp: e.sdp ?? "" });
    } else if (e.t === "ready") {
      this.d.onStep?.("ready");
      this.ready = true;
      if (this.d.hold && this.mic && !this.held) void this.attach(); // silence until now
      this.maybeReady();
      if (this.d.retries && this.status === "connecting")
        this.after(MEDIA_TIMEOUT_MS, () => {
          if (this.pc === pc && this.status === "connecting" && !this.onlyMicMissing())
            this.finish("connect");
        });
    } else if (e.t === "text" && e.who && e.d) {
      // The rest of an answer that has made way for a typed message does not belong to the next one.
      if (!e.typed && !(e.who === "assistant" && this.typed?.stale)) this.text(e.who, e.d);
    } else if (e.t === "crisis") {
      this.d.audio.muted = true;
      this.d.onCrisis();
      this.finish("crisis");
    } else if (e.t === "closing") {
      this.closing = e.reason ?? "provider";
      this.closeMic();
      // Between two answers there is nothing to finish.
      if (this.status !== "speaking" && this.status !== "thinking" && !this.early)
        this.finish(this.closing);
    } else if (e.t === "end") this.finish(e.reason ?? "provider");
  }

  private askForAnswer(typed: Typed) {
    if (this.typed !== typed || typed.asked) return;
    typed.asked = true;
    this.command({ type: "response.create" });
  }

  /** What the voice service says on the data channel; only the beginning and end of an answer matter. */
  private serviceSays(data: string) {
    let e: { type?: unknown; error?: { code?: unknown } | null };
    try {
      e = JSON.parse(data);
    } catch {
      return;
    }
    const { type } = e;
    if (type === "response.created") {
      this.answering = this.sounding = true;
      if (this.typed?.asked) {
        this.taken = this.typed;
        this.typed = null;
      }
    } else if (type === "output_audio_buffer.stopped" || type === "output_audio_buffer.cleared") {
      this.sounding = this.answering;
    } else if (type === "response.done") {
      this.answering = false;
      this.taken = null;
      if (this.typed) this.askForAnswer(this.typed);
    } else if (e.error?.code === "conversation_already_has_active_response") {
      // The service had begun an answer to something spoken in the same moment: asked again after it.
      const typed = (this.typed ??= this.taken);
      this.taken = null;
      if (!typed) return;
      typed.asked = false;
      if (!this.answering) this.after(CANCEL_MS, () => this.askForAnswer(typed));
    }
  }

  /** Connected, and there is no sound from the microphone yet; that has its own limits. */
  private onlyMicMissing() {
    return (
      (this.micPending || !(this.hearing || this.unsure)) &&
      this.ready &&
      this.pc?.connectionState === "connected"
    );
  }

  private maybeReady() {
    if (!this.ready || this.pc?.connectionState !== "connected" || this.status !== "connecting")
      return;
    if (!this.mic || !(this.hearing || this.unsure) || !this.sending) return;
    if (!this.liveAt) this.clearTimers();
    this.micChangedAt = Date.now(); // the sound starts with the connection
    this.liveAt = Date.now();
    this.d.onStep?.("live");
    this.set("listening");
    if (this.held?.spoke()) {
      this.d.onHeld?.(this.held.lagMs());
      this.held.open(() => {
        void this.sendMic();
        // A cough was kept, and no word: as when nobody has said anything.
        if (this.status === "listening" && this.micOpen && !this.userText) this.waitForSpeech();
      });
    } else {
      void this.sendMic();
      this.waitForSpeech();
    }
    this.poll ??= setInterval(() => void this.measure(), POLL_MS);
  }

  private text(who: "user" | "assistant", d: string) {
    this.clear("noSpeech");
    this.d.onText(who, d);
    if (who === "user") {
      // It has been understood: the microphone works. Not what comes so soon that it belongs to the turn before.
      if (this.mic && Date.now() - this.openedAt > LATE_TEXT_MS) this.heardMic(this.mic);
      this.userText += d;
      if (this.old) this.oldIsOver();
      return;
    }
    const late = this.old !== null || (Date.now() < this.oldTextUntil && !this.userText);
    if (this.replyStarted || !late) this.replyText += d;
    if (this.replyStarted) return;
    // Nobody has spoken since the tap, so this still belongs to the answer that was interrupted,
    // however late it comes. Taking it for a new one would make that answer audible again.
    if (this.old) return;
    if (Date.now() < this.oldTextUntil && !this.userText) return;
    if (!this.early) this.earlyAt = Date.now();
    this.early += d;
    if (this.early.trim().length >= ANSWER_CHARS) this.beginReplyByText();
  }

  private beginReplyByText() {
    this.beginReply();
    this.lastSoundAt = Date.now() + 1500; // the first words can arrive before their sound
  }

  /** An answer has begun: its text or its sound is here, whichever comes first. */
  private beginReply() {
    this.replyStarted = true;
    this.early = "";
    this.lastSoundAt = Date.now();
    this.oldIsOver();
    this.userTurn();
    if (this.mode === "tap") this.closeMicAfterWords();
    this.clear("noSpeech");
    this.clear("keepOpen");
    this.set("speaking");
  }

  private oldIsOver() {
    this.old = null;
    this.loudPolls = this.quietPolls = 0;
    this.d.audio.muted = this.d.quiet?.() ?? false;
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
    let own: number | null = null;
    try {
      (await pc.getStats()).forEach((s) => {
        const r = s as { type: string; kind?: string; audioLevel?: number };
        if (r.kind !== "audio") return;
        if (r.type === "inbound-rtp") level = Math.max(level, r.audioLevel ?? 0);
        if (r.type === "media-source") own = r.audioLevel ?? own;
      });
    } catch {
      return;
    }
    if (pc !== this.pc) return;
    const now = Date.now();
    if (this.unsure && this.mic && own) this.heardMic(this.mic);
    // The kept words come out of the page's own sound; when that stands still, the microphone goes on.
    if (this.held && !this.listens()) void this.sendMic();
    if (this.d.audio.paused && this.d.audio.srcObject) {
      // iOS can pause the sound when the microphone opens or closes: the answer must go on. Any
      // other pause is meant (headphones taken off): it must not go on from the speaker.
      if (now - this.micChangedAt > MIC_CHANGE_MS) return this.finish("sound");
      void Promise.resolve(this.d.audio.play()).catch(() => undefined);
    }
    this.count(now, level, own);
    if (level > QUIET_LEVEL) this.lastSoundAt = Math.max(this.lastSoundAt, now);
    if (this.old) {
      if (own !== null && own > VOICE_LEVEL) this.old.spokenAt ??= now;
      const { since, spokenAt } = this.old;
      if (
        spokenAt === null
          ? own === null && now - since >= OLD_MAX_MS
          : now - spokenAt >= OLD_SPOKEN_MS
      )
        this.oldIsOver();
      return;
    }
    if (this.early && now - this.earlyAt >= SHORT_TEXT_MS) {
      if (!LISTENING_SOUND.test(this.early.trim())) return this.beginReplyByText();
      this.early = "";
      if (this.closing) return this.finish(this.closing);
    }
    // "waiting": the answer only paused, and goes on.
    if (["listening", "thinking", "waiting"].includes(this.status)) {
      // A sound that goes on from before is not a new answer.
      if (level <= QUIET_LEVEL) this.quietPolls++;
      this.loudPolls = level > VOICE_LEVEL && this.quietPolls >= 2 ? this.loudPolls + 1 : 0;
      if (this.loudPolls >= ANSWER_POLLS) this.beginReply();
      return;
    }
    if (this.status !== "speaking" || now - this.lastSoundAt <= REPLY_QUIET_MS) return;
    this.replyStarted = false;
    this.oldTextUntil = now + OLD_TEXT_MS;
    this.loudPolls = 0;
    this.quietPolls = 2;
    this.sounding = false;
    this.answered();
    this.userTurn(); // its text can arrive after the answer has begun
    if (this.closing) return this.finish(this.closing);
    if (this.mode === "handsfree" || this.micOpen) return this.set("listening");
    this.set("waiting");
    this.clear("keepOpen");
    this.keepOpen = this.after(KEEP_OPEN_MS, () => this.finish("quiet"));
  }

  private count(now: number, level: number, own: number | null) {
    if (level > VOICE_LEVEL && !this.d.audio.muted) {
      this.soundAt ??= now;
      this.soundEnd = now;
      this.heard += POLL_MS;
    } else if (!this.replyStarted && this.soundAt !== null && now - this.soundEnd > 1000) {
      this.soundAt = null; // a noise, not an answer
      this.heard = 0;
    }
    if (own !== null && own > VOICE_LEVEL && this.soundAt === null && !this.replyStarted)
      this.ownAt = now;
  }

  private answered() {
    const text = this.replyText.trim();
    if (text || this.soundAt !== null)
      this.d.onAnswer?.({
        firstSoundMs:
          this.soundAt !== null && this.ownAt !== null ? this.soundAt - this.ownAt : null,
        heardMs: this.heard,
        chars: text.length,
        complete: /[.!?…]["'”’)]*$/.test(text) && this.heard >= text.length * MS_PER_CHAR,
      });
    this.ownAt = this.soundAt = null;
    this.heard = 0;
    this.replyText = "";
  }

  private waitForSpeech() {
    if (this.mode !== "tap") return;
    this.clear("noSpeech");
    this.noSpeech = this.after(NO_SPEECH_MS, () => this.finish("no_speech"));
  }

  private takeMic(mic: MediaStream) {
    this.mic = mic;
    this.openedAt = Date.now();
    this.muted = false;
    this.micChangedAt = Date.now();
    for (const t of mic.getTracks()) {
      const lost = () => {
        if (this.mic === mic) this.finish("mic_lost");
      };
      t.addEventListener("ended", lost);
      // iOS mutes the track for a phone call or Siri. A short mute at the start is normal.
      t.addEventListener("mute", () => {
        if (this.mic === mic) {
          this.muted = true;
          this.doubt("waiting");
        }
        this.after(2500, () => {
          if (t.muted) lost();
        });
      });
      t.addEventListener("unmute", () => {
        if (this.mic !== mic) return;
        this.muted = false;
        this.tell();
      });
    }
  }

  /** The last word was said longer ago than it was sent: the wait for the answer counts from there. */
  private noteLastWord() {
    if (this.held?.spoke()) this.ownAt = Date.now() - this.held.quietMs();
  }

  /**
   * Nothing is kept any more: the microphone itself is sent from here on. When that cannot be done, its sound
   * goes on the way it has come so far.
   */
  private async sendMic() {
    const { held } = this;
    if (!held) return; // it is sent already
    this.noteLastWord();
    const done = await this.swap(this.mic?.getAudioTracks()[0] ?? this.silent);
    if (this.held !== held) return;
    if (!done && this.mic) {
      if (!this.listens()) this.finish("mic_failed"); // neither way is left
      return;
    }
    this.held = null;
    held.release();
  }

  /**
   * Tap to talk, and an answer has begun. What is still being sent may be the question itself, after a "Hi"
   * that is being answered now: then the microphone closes when the user has finished.
   */
  private closeMicAfterWords() {
    const { mic, held } = this;
    if (!mic || !held || held.lagMs() === 0) return this.closeMic();
    held.open(() => {
      this.noteLastWord();
      this.closeMic();
      if (this.status === "listening") this.set("thinking");
    });
    this.after(REST_MS, () => {
      if (this.mic === mic && this.held === held) this.closeMic(true); // a noise that does not end
    });
  }

  /** Stops the microphone itself (the recording indicator goes off) and sends silence instead. */
  private closeMic(finishFirst = false) {
    this.asked++; // one that is still being opened is not wanted any more
    this.stopHint();
    this.micPending = false;
    this.stopWaiting();
    const mic = this.mic;
    if (!mic) return;
    this.mic = null;
    this.tell();
    this.micChangedAt = Date.now();
    if (finishFirst && this.held && this.held.lagMs() > 0) {
      this.held.open(() => void this.sendMic()); // then silence
      return stopAll(mic);
    }
    this.held?.release();
    this.held = null;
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
    if (AGAIN.has(end) && this.connectAgain(end)) return;
    const idle = ["connecting", "listening", "waiting"].includes(this.status) && !this.userText;
    this.epoch++;
    this.stopHint();
    this.asked++;
    this.clearTimers();
    if (this.poll) clearInterval(this.poll);
    this.poll = null;
    if (this.replyStarted) this.answered();
    const said = this.userText.trim();
    this.userText = "";
    const unanswered = NOT_AGAIN.has(end) ? null : (this.typed?.text ?? null);
    this.typed = null;
    if (
      this.status === "connecting" &&
      (end === "connect" || end === "provider") &&
      this.held?.spoke()
    )
      line = VOICE_LINES.connect_unheard ?? line;
    const mic = this.mic;
    this.mic = null;
    this.micPending = false;
    this.stopWaiting();
    this.held?.release();
    this.held = null;
    if (mic) stopAll(mic);
    this.silent?.stop();
    this.silent = null;
    this.hangUp();
    this.d.audio.pause();
    this.set("idle");
    if (said && end !== "crisis") this.d.onUserTurn(said);
    if (unanswered) this.d.onUnanswered(unanswered);
    this.d.onEnd(end, line, idle);
  }

  private hangUp() {
    this.stream?.abort();
    this.stream = null;
    const { dc, pc } = this;
    this.dc = null;
    this.pc = null;
    this.sender = null;
    try {
      dc?.close();
      pc?.close();
    } catch {
      /* closed already */
    }
    this.d.audio.srcObject = null;
  }

  private set(s: LiveStatus) {
    if (this.status === s) return;
    this.status = s;
    this.d.onStatus(s);
    // Back from an answer, for example to a typed question: that says nothing about the microphone.
    if (s === "listening" && this.mic && !this.hearing) {
      this.hint = "waiting";
      this.startHint();
    }
    this.tell();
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

/** What the server refused, in its own words where those are written for the customer. */
function refusal(status: number, b: { code?: string; error?: string }): [LiveEnd, string | null] {
  const own = (end: LiveEnd): [LiveEnd, string | null] => [
    end,
    b.error ?? VOICE_LINES[end] ?? null,
  ];
  if (b.code === "crisis") return ["refused", null];
  if (b.code === "live_voice_minutes") return own("minutes");
  if (b.code === "live_voice_budget") return own("budget");
  if (b.code === "live_voice_off" || b.code === "live_voice_refused") return own("off");
  if (b.code === "live_voice_replaced" || b.code === "premium_required") return own("refused");
  if (status === 429) return ["refused", "Please wait a moment before you talk again."];
  if (status === 401) return ["refused", "Please sign in again to talk."];
  if (status === 403)
    return ["refused", "Talking needs your permission to use AI. Turn it on in Profile, Privacy."];
  return ["off", VOICE_LINES.off ?? null];
}
