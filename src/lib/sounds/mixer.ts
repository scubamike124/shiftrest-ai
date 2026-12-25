/**
 * Soundscape mixer. Holds one shared AudioContext and a map of active
 * tracks. Per-track gain is independent of master volume. Mobile-safe:
 * the AudioContext is only created/resumed after a user gesture.
 *
 * In the iPhone app the mix leaves through an <audio> element instead of the
 * context's own output. iOS mutes plain Web Audio with the silent switch and
 * interrupts it when the phone locks; people start these sounds and lock the
 * phone to sleep. Playing on needs the app's "audio" background mode as well.
 * The element plays only while a sound is on, never silently.
 */
import { TRACK_BY_SLUG, type SoundTrack } from "./catalog";
import { buildSynth, type SynthInstance } from "./synth";
import { isNativeApp } from "@/lib/native-app";

/** The sleep timer lowers the sound over this long before it stops. */
const FADE_S = 20;

type ActiveTrack = {
  gain: GainNode;
  synth?: SynthInstance;
  audio?: HTMLAudioElement;
  source?: MediaElementAudioSourceNode;
};

class Mixer {
  private ctx: AudioContext | null = null;
  private master: GainNode | null = null;
  /** After the master volume; only the sleep timer's fade moves it. */
  private fade: GainNode | null = null;
  /** The iPhone app's output; null: the context's own output is used. */
  private out: HTMLAudioElement | null = null;
  /** A voice call has the audio: the sounds that are on wait, silent, until it ends. */
  private held = false;
  /** iOS took the audio away (a phone call, an alarm) and has not given it back yet. */
  private interrupted = false;
  /** When the sleep timer ends (ms since 1970). */
  private timerEndsAt: number | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private listeners = new Set<() => void>();
  private active = new Map<string, ActiveTrack>();
  private _masterVolume = 0.8;

  /** Subscribe to active-track / volume changes. */
  subscribe(fn: () => void) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private emit() {
    for (const fn of this.listeners) fn();
  }

  private async ensureContext(): Promise<{ ctx: AudioContext; master: GainNode }> {
    if (this.ctx && this.master) {
      this.held = false;
      if (this.ctx.state !== "running") await this.ctx.resume().catch(() => {});
      return { ctx: this.ctx, master: this.master };
    }
    type WindowWithWebkitAudio = Window & { webkitAudioContext?: typeof AudioContext };
    const w = window as WindowWithWebkitAudio;
    const AC = window.AudioContext || w.webkitAudioContext;
    if (!AC) throw new Error("Web Audio not supported in this browser.");
    const ctx = new AC();
    if (ctx.state === "suspended") await ctx.resume().catch(() => {});
    const master = ctx.createGain();
    master.gain.value = this._masterVolume;
    const fade = ctx.createGain();
    master.connect(fade);
    this.ctx = ctx;
    this.master = master;
    this.fade = fade;
    this.connectOutput(ctx, fade);
    ctx.onstatechange = () => this.contextChanged();
    return { ctx, master };
  }

  private connectOutput(ctx: AudioContext, fade: GainNode) {
    if (isNativeApp() && typeof ctx.createMediaStreamDestination === "function") {
      try {
        const stream = ctx.createMediaStreamDestination();
        const out = new Audio();
        out.srcObject = stream.stream;
        out.addEventListener("pause", () => this.outputPaused());
        fade.connect(stream);
        this.out = out;
        return;
      } catch {
        try { fade.disconnect(); } catch { /* ignore */ }
      }
    }
    fade.connect(ctx.destination);
  }

  /** Starts the app's output. If it is refused, the context's own output takes over: sound first. */
  private async startOutput() {
    const { out, ctx, fade } = this;
    if (!out || !ctx || !fade || !out.paused) return;
    try {
      await out.play();
    } catch {
      if (this.out !== out) return;
      this.out = null;
      try { fade.disconnect(); } catch { /* ignore */ }
      fade.connect(ctx.destination);
      return;
    }
    // Stopped while it was starting: do not leave a silent player behind.
    if (this.active.size === 0) return this.rest();
    this.lockScreen(true);
  }

  /** Nothing plays any more: the app gives the iPhone's audio back. */
  private rest() {
    if (!this.out || this.active.size > 0) return;
    this.interrupted = false;
    this.silence();
  }

  private silence() {
    this.out?.pause();
    if (this.out) this.lockScreen(false);
    void this.ctx?.suspend().catch(() => {});
  }

  /** Something should be heard right now. */
  private wanted() {
    return this.active.size > 0 && !this.held;
  }

  private contextChanged() {
    if (!this.ctx || !this.wanted()) return;
    // "interrupted" is iOS's own state: a phone call, an alarm, Siri.
    if ((this.ctx.state as string) === "interrupted") this.interrupted = true;
    else if (this.interrupted) void this.recover();
  }

  /** After an interruption: go on. iOS may refuse at first, so it is tried a few times. */
  private async recover() {
    for (const wait of [0, 1_000, 3_000, 10_000]) {
      if (wait) await new Promise((r) => setTimeout(r, wait));
      if (!this.ctx || !this.interrupted || !this.wanted()) return;
      if (this.ctx.state !== "running") await this.ctx.resume().catch(() => {});
      if (this.ctx.state !== "running") continue;
      await this.startOutput();
      if (!this.out || !this.out.paused) {
        this.interrupted = false;
        this.scheduleFade();
        return;
      }
    }
  }

  /**
   * The app's output stopped and nobody here asked for it. An interruption is waited out (above). Anything else is the
   * iPhone's own pause, for example headphones that were taken off: the sounds then end instead of going on aloud.
   */
  private outputPaused() {
    if (!this.wanted()) return;
    setTimeout(() => {
      if (this.wanted() && !this.interrupted && this.out?.paused) void this.stopAll();
    }, 700);
  }

  /** A voice call starts: the sounds that are on fall silent. The sleep timer keeps its time. */
  pauseForCall() {
    if (!this.wanted()) return;
    this.held = true;
    this.silence();
  }

  /** The call is over: what was on goes on, unless it was stopped or its timer ended meanwhile. */
  async resumeAfterCall() {
    if (!this.held) return;
    this.held = false;
    if (!this.ctx || this.active.size === 0) return;
    await this.ctx.resume().catch(() => {});
    await this.startOutput();
    this.scheduleFade();
  }

  private lockScreen(on: boolean) {
    try {
      const ms = navigator.mediaSession;
      if (!ms) return;
      ms.metadata = on && typeof MediaMetadata === "function" ? new MediaMetadata({ title: "Sleep sounds", artist: "RestPilot" }) : null;
      const stop = on ? () => void this.stopAll() : null;
      ms.setActionHandler("pause", stop);
      ms.setActionHandler("stop", stop);
    } catch { /* the lock screen is optional */ }
  }

  get masterVolume() {
    return this._masterVolume;
  }

  setMasterVolume(v: number) {
    this._masterVolume = Math.max(0, Math.min(1, v));
    if (this.master && this.ctx) {
      this.master.gain.setTargetAtTime(this._masterVolume, this.ctx.currentTime, 0.05);
    }
    this.emit();
  }

  isActive(slug: string) {
    return this.active.has(slug);
  }

  /** Per-track volume in [0, 1]. Returns 0 when the track isn't active. */
  trackVolume(slug: string): number {
    const a = this.active.get(slug);
    if (!a || !this.ctx) return 0;
    return a.gain.gain.value;
  }

  async play(slug: string, volume?: number) {
    const def = TRACK_BY_SLUG[slug];
    if (!def) return;
    const { ctx, master } = await this.ensureContext();

    // Already playing: just update volume.
    const existing = this.active.get(slug);
    if (existing) {
      if (volume !== undefined) {
        existing.gain.gain.setTargetAtTime(volume, ctx.currentTime, 0.05);
      }
      void this.startOutput(); // a call may have paused it
      this.emit();
      return;
    }

    const gain = ctx.createGain();
    const target = volume ?? def.defaultVolume;
    gain.gain.value = 0;
    gain.connect(master);

    const entry: ActiveTrack = { gain };

    if (def.kind === "synth") {
      const synth = buildSynth(ctx, def.synth);
      synth.output.connect(gain);
      entry.synth = synth;
    } else {
      if (!def.src) {
        // File not yet sourced. Don't spin up a silent node.
        gain.disconnect();
        return;
      }
      const audio = new Audio(def.src);
      audio.crossOrigin = "anonymous";
      audio.loop = true;
      const source = ctx.createMediaElementSource(audio);
      source.connect(gain);
      void audio.play().catch(() => {});
      entry.audio = audio;
      entry.source = source;
    }

    this.active.set(slug, entry);
    void this.startOutput();
    // Smooth fade-in to target volume.
    gain.gain.setTargetAtTime(target, ctx.currentTime, 0.25);
    this.emit();
  }

  setTrackVolume(slug: string, volume: number) {
    const a = this.active.get(slug);
    if (!a || !this.ctx) return;
    a.gain.gain.setTargetAtTime(Math.max(0, Math.min(1, volume)), this.ctx.currentTime, 0.05);
    this.emit();
  }

  async stop(slug: string) {
    const a = this.active.get(slug);
    if (!a || !this.ctx) return;
    const ctx = this.ctx;
    // Fade out, then tear down.
    a.gain.gain.setTargetAtTime(0, ctx.currentTime, 0.15);
    await new Promise((r) => setTimeout(r, 400));
    try { a.synth?.stop(); } catch { /* ignore */ }
    try {
      if (a.audio) {
        a.audio.pause();
        a.audio.src = "";
      }
    } catch { /* ignore */ }
    try { a.source?.disconnect(); } catch { /* ignore */ }
    try { a.gain.disconnect(); } catch { /* ignore */ }
    this.active.delete(slug);
    this.rest();
    this.emit();
  }

  async stopAll() {
    const slugs = [...this.active.keys()];
    await Promise.all(slugs.map((s) => this.stop(s)));
    this.clearTimer();
  }

  /** Apply a {slug, volume}[] mix: starts new tracks, stops removed ones. */
  async applyMix(tracks: { slug: string; volume: number }[]) {
    const want = new Map(tracks.map((t) => [t.slug, t.volume]));
    // Stop tracks that should no longer play.
    for (const slug of [...this.active.keys()]) {
      if (!want.has(slug)) await this.stop(slug);
    }
    // Start / adjust desired tracks.
    for (const [slug, volume] of want) {
      if (this.active.has(slug)) {
        this.setTrackVolume(slug, volume);
      } else {
        await this.play(slug, volume);
      }
    }
  }

  /** Current mix as a serializable array (for "Save mix"). */
  snapshot(): { slug: string; volume: number }[] {
    return [...this.active.entries()].map(([slug, a]) => ({
      slug,
      volume: a.gain.gain.value,
    }));
  }

  setSleepTimer(minutes: number | null) {
    this.clearTimer();
    if (!minutes || minutes <= 0) return;
    this.timerEndsAt = Date.now() + minutes * 60_000;
    this.scheduleFade();
    this.timer = setTimeout(() => {
      void this.stopAll();
    }, minutes * 60_000);
  }

  /** The fade runs on the audio clock. That clock stands still in a call, so the fade is set again afterwards. */
  private scheduleFade() {
    if (!this.ctx || !this.fade || this.timerEndsAt === null) return;
    const now = this.ctx.currentTime;
    const end = now + Math.max(0, this.timerEndsAt - Date.now()) / 1000;
    this.fade.gain.cancelScheduledValues(0);
    this.fade.gain.setValueAtTime(1, Math.max(now, end - FADE_S));
    this.fade.gain.linearRampToValueAtTime(0, end);
  }

  clearTimer() {
    this.timerEndsAt = null;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.ctx && this.fade) {
      this.fade.gain.cancelScheduledValues(0);
      this.fade.gain.setValueAtTime(1, this.ctx.currentTime);
    }
  }

  listActive(): SoundTrack[] {
    return [...this.active.keys()]
      .map((s) => TRACK_BY_SLUG[s])
      .filter((t): t is SoundTrack => Boolean(t));
  }
}

export { Mixer };
export const mixer = new Mixer();
