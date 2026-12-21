// On-device speech fallback for the Companion (Web Speech API `speechSynthesis`).
//
// Last link of the voice chain: provider A -> provider B -> this. Mirrors the
// proven DateWise voice design (neural/provider voice first, the OS voice when the
// provider is missing, fails or is too slow), using the only on-device TTS a
// WKWebView/Capacitor shell has. No network, no key, no cost.
//
// iOS note: like <audio>, speechSynthesis only starts after a user gesture in the
// page. That is satisfied here because the Companion has already been tapped by the
// time a reply is spoken; if iOS still refuses, the result is "blocked" and the
// caller shows the tap-to-hear state instead of a generic error.

export type DeviceSpeechResult =
  | "spoken" // played to the end (or was cancelled by a newer turn)
  | "unsupported" // no speechSynthesis in this webview
  | "blocked" // the OS needs a tap first (not-allowed)
  | "error"; // started badly / never started / no usable voice

export type DeviceSpeechOptions = {
  /** BCP-47 language, e.g. "en-US". Defaults to the document/browser language. */
  lang?: string;
  localVoice?: SpeechSynthesisVoice;
  /** 1 = normal. The Companion's sleep mode asks for a slower voice. */
  rate?: number;
  volume?: number;
  /** Give up if the OS never fires `start` within this long (iOS can silently drop). */
  startTimeoutMs?: number;
  /** Called once the OS actually starts speaking (so the UI can show "speaking" truthfully). */
  onStart?: () => void;
  /** Injected for tests. */
  synth?: SpeechSynthesis | null;
  makeUtterance?: (text: string) => SpeechSynthesisUtterance;
};

let activeUtterance: SpeechSynthesisUtterance | null = null;
/** iOS loads its voices lazily: the very first utterance of a session may take much longer to start. */
let deviceHasStarted = false;
const FIRST_START_TIMEOUT_MS = 8000;
const START_TIMEOUT_MS = 4000;

export function deviceSpeechSupported(synth?: SpeechSynthesis | null): boolean {
  const s = synth ?? (typeof window !== "undefined" ? window.speechSynthesis : null);
  return !!s && typeof s.speak === "function";
}

export function cancelDeviceSpeech(synth?: SpeechSynthesis | null): void {
  const s = synth ?? (typeof window !== "undefined" ? (window.speechSynthesis ?? null) : null);
  activeUtterance = null;
  try {
    s?.cancel();
  } catch {
    /* noop */
  }
}

/** Prefer an enhanced/premium voice for the language, then any voice for it, else the OS default. */
export function pickDeviceVoice(
  voices: SpeechSynthesisVoice[],
  lang: string,
): SpeechSynthesisVoice | null {
  const want = lang.toLowerCase();
  const base = want.split("-")[0];
  const exact = voices.filter((v) => v.lang?.toLowerCase().replace("_", "-") === want);
  const sameBase = voices.filter((v) => v.lang?.toLowerCase().startsWith(base));
  const pool = exact.length ? exact : sameBase;
  if (!pool.length) return null;
  const quality = (v: SpeechSynthesisVoice) =>
    /premium|enhanced|neural/i.test(`${v.name} ${v.voiceURI}`) ? 0 : 1;
  return [...pool].sort((a, b) => quality(a) - quality(b))[0] ?? null;
}

export function speakOnDevice(
  text: string,
  opts: DeviceSpeechOptions = {},
): Promise<DeviceSpeechResult> {
  const synth =
    opts.synth !== undefined
      ? opts.synth
      : typeof window !== "undefined"
        ? (window.speechSynthesis ?? null)
        : null;
  if (!deviceSpeechSupported(synth) || !synth) return Promise.resolve("unsupported");

  const clean = text.trim().slice(0, 4000);
  if (!clean) return Promise.resolve("spoken");

  return new Promise<DeviceSpeechResult>((resolve) => {
    let u: SpeechSynthesisUtterance;
    try {
      u = opts.makeUtterance ? opts.makeUtterance(clean) : new SpeechSynthesisUtterance(clean);
    } catch {
      resolve("unsupported");
      return;
    }
    const lang = opts.lang ?? (typeof navigator !== "undefined" && navigator.language) ?? "en-US";
    u.lang = lang || "en-US";
    try {
      const v = opts.localVoice ?? pickDeviceVoice(synth.getVoices?.() ?? [], u.lang);
      if (v) u.voice = v;
    } catch {
      /* default voice */
    }
    u.rate = opts.rate ?? 1;
    u.volume = opts.volume ?? 1;

    let settled = false;
    let started = false;
    const finish = (r: DeviceSpeechResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(startTimer);
      clearTimeout(endTimer);
      if (activeUtterance === u) activeUtterance = null;
      resolve(r);
    };
    // iOS can accept speak() and then never start (no gesture / audio session busy).
    const startTimer = setTimeout(
      () => {
        if (!started) {
          if (activeUtterance !== u) return finish("spoken");
          try {
            synth.cancel();
          } catch {
            /* noop */
          }
          finish("blocked");
        }
      },
      opts.startTimeoutMs ?? (deviceHasStarted ? START_TIMEOUT_MS : FIRST_START_TIMEOUT_MS),
    );
    // Hard ceiling so a lost `end` event can never wedge the speech queue.
    const endTimer = setTimeout(
      () => {
        if (activeUtterance !== u) return finish("spoken");
        // The OS never reported the end: stop the utterance so it cannot talk over the next one.
        try {
          synth.cancel();
        } catch {
          /* noop */
        }
        finish("spoken");
      },
      Math.min(120_000, 8000 + clean.length * 120),
    );

    u.onstart = () => {
      if (settled || activeUtterance !== u) return;
      started = true;
      deviceHasStarted = true;
      clearTimeout(startTimer);
      try {
        opts.onStart?.();
      } catch {
        /* noop */
      }
    };
    u.onend = () => finish("spoken");
    u.onerror = (e: SpeechSynthesisErrorEvent) => {
      const err = (e as { error?: string }).error;
      if (err === "canceled" || err === "interrupted")
        finish("spoken"); // superseded by a newer turn
      else if (err === "not-allowed") finish("blocked");
      else finish("error");
    };

    activeUtterance = u;
    try {
      synth.speak(u);
    } catch {
      finish("error");
    }
  });
}
