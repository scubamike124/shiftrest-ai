// Shared pieces of the browser voice harness: a local stand-in server for the paid services
// (speech to text, the AI reply, text to speech) and a Chromium launcher with a fake microphone.
// Nothing here talks to a real provider, a real account or the real website.
import http from "node:http";
import { readFileSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const HERE = dirname(fileURLToPath(import.meta.url));
// Playwright from the usual place, or from PLAYWRIGHT_MODULE (the path of its index.mjs) when it is
// installed somewhere Node does not look (a global install).
export const { chromium } = await import(process.env.PLAYWRIGHT_MODULE ?? "playwright");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export { sleep };

/** Default stand-in service times (ms). Fixed, so before/after runs differ only by the page's own code. */
export const DEFAULT_DELAYS = {
  stt: 650, // upload + transcription
  aiFirstToken: 550, // request to the first streamed word
  aiTokenGap: 45, // between streamed words
  ttsHeaders: 320, // TTS route answers (headers)
  ttsFirstByte: 120, // headers to the first audio byte
  ttsBodyRate: 6, // the clip downloads this many times faster than it plays
};

export const REPLY =
  "That sounds like a long shift. Let's keep tonight simple and calm. Dim the lights, put your phone away, and give yourself twenty minutes to wind down before bed.";

/** Loudest 100 ms (RMS, 0..1) of the 16-bit WAV inside a multipart upload. */
function loudestSecond(upload) {
  const at = upload.indexOf("RIFF");
  if (at < 0) return 0;
  const data = upload.indexOf("data", at);
  if (data < 0) return 0;
  const start = data + 8;
  const win = 1600; // 100 ms at 16 kHz
  let best = 0;
  for (let i = start; i + win * 2 <= upload.length; i += win * 2) {
    let sum = 0;
    for (let k = 0; k < win; k++) {
      const v = upload.readInt16LE(i + k * 2) / 32768;
      sum += v * v;
    }
    best = Math.max(best, Math.sqrt(sum / win));
  }
  return best;
}

/**
 * Starts the stand-in server. `state` is mutable so a scenario can change delays or inject a
 * failure for the next request: state.fail = { stt?: n, ai?: n, tts?: n } (HTTP status to answer
 * once), state.hang = { stt?: true, ... } (never answer).
 */
export async function startServer({ outDir = join(HERE, "out"), delays = {}, pcm = true } = {}) {
  const state = {
    delays: { ...DEFAULT_DELAYS, ...delays },
    pcm,
    fail: {},
    hang: {},
    /** stall.tts = true: the voice answer starts, then stops arriving (the connection stays open). */
    stall: {},
    /** The voice answer stops arriving for this long in the middle of every clip (ms). */
    pauseMs: 0,
    /** The answer ends at the length limit. */
    cut: false,
    log: [],
    transcript: "I just got home from a long shift and I can't switch off.",
    reply: REPLY,
    /** Number each reply so that no two replies share a sentence (the page caches identical clips). */
    varyReply: true,
    aiCount: 0,
    t0: Date.now(),
  };
  const note = (kind, extra = {}) => state.log.push({ at: Date.now() - state.t0, wall: Date.now(), kind, ...extra });
  const body = (req) =>
    new Promise((res) => {
      const parts = [];
      req.on("data", (c) => parts.push(c));
      req.on("end", () => res(Buffer.concat(parts)));
    });
  const takeFailure = (name) => {
    const f = state.fail[name];
    if (f === undefined) return null;
    if (typeof f === "object") {
      if (f.times !== undefined && --f.times <= 0) delete state.fail[name];
      return f.status;
    }
    delete state.fail[name];
    return f;
  };
  const tone = (seconds) => {
    const pick = [1, 2, 3, 4, 6, 8].find((d) => d >= seconds) ?? 8;
    return readFileSync(join(outDir, `tone-${pick}.mp3`));
  };
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, "http://x");
    const path = url.pathname;
    try {
      if (req.method === "GET" && (path === "/" || path === "/companion")) {
        res.writeHead(200, { "content-type": "text/html", "cache-control": "no-store" });
        return res.end(readFileSync(join(HERE, "index.html")));
      }
      if (req.method === "GET" && (path === "/bundle.js" || path === "/bundle.js.map")) {
        const f = join(state.bundleDir ?? outDir, path.slice(1));
        if (!existsSync(f)) return res.writeHead(404).end();
        res.writeHead(200, { "content-type": "text/javascript", "cache-control": "no-store" });
        return res.end(readFileSync(f));
      }
      if (path === "/api/stt" && req.method === "POST") {
        const buf = await body(req);
        note("stt", { bytes: buf.length });
        if (state.hang.stt) return; // never answers
        await sleep(state.delays.stt);
        const failure = takeFailure("stt");
        if (failure) {
          res.writeHead(failure, { "content-type": "application/json" });
          return res.end(JSON.stringify({ error: "stand-in failure", code: "ai_provider_unavailable", retryable: true }));
        }
        res.writeHead(200, {
          "content-type": "application/json",
          "cache-control": "no-store",
          "server-timing": `prepare;dur=60, upstream;dur=${state.delays.stt - 60}, usage;dur=0`,
        });
        // Like a real transcription: a recording with no voice in it comes back empty.
        return res.end(JSON.stringify({ text: loudestSecond(buf) > 0.02 ? state.transcript : "" }));
      }
      if (path === "/api/ai" && req.method === "POST") {
        await body(req);
        note("ai");
        if (state.hang.ai) return;
        const failure = takeFailure("ai");
        if (failure) {
          await sleep(200);
          res.writeHead(failure, { "content-type": "application/json" });
          return res.end(JSON.stringify({ error: "stand-in failure", code: "ai_provider_unavailable", retryable: true }));
        }
        await sleep(state.delays.aiFirstToken);
        note("ai_first_token_sent");
        res.writeHead(200, {
          "content-type": "text/event-stream",
          "cache-control": "no-store",
          "server-timing": "prepare;dur=80, upstream;dur=400",
        });
        state.aiCount += 1;
        const NUMBERS = ["one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "eleven", "twelve", "thirteen", "fourteen", "fifteen", "sixteen"];
        const text = state.varyReply
          ? `Okay, thought ${NUMBERS[(state.aiCount - 1) % NUMBERS.length]} for tonight. ${state.reply}`.trim()
          : state.reply;
        const words = text.split(/(?<= )/);
        for (const w of words) {
          if (res.destroyed) return;
          res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: w } }] })}\n\n`);
          await sleep(state.delays.aiTokenGap);
        }
        res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: state.cut ? "length" : "stop" }] })}\n\n`);
        res.write("data: [DONE]\n\n");
        return res.end();
      }
      if ((path === "/api/tts" || path === "/api/tts-elevenlabs") && req.method === "POST") {
        const raw = await body(req);
        let json = {};
        try {
          json = JSON.parse(raw.toString("utf8"));
        } catch {
          /* not JSON */
        }
        const text = String(json.text ?? json.input ?? "");
        const seconds = Math.min(8, Math.max(0.6, text.length * 0.06));
        note("tts", { chars: text.length, format: json.format ?? null, seconds: Math.round(seconds * 10) / 10 });
        if (state.hang.tts) return;
        await sleep(state.delays.ttsHeaders);
        const failure = takeFailure("tts");
        if (failure) {
          res.writeHead(failure, { "content-type": "application/json", "x-tts-reason": "unavailable" });
          return res.end(JSON.stringify({ fallback: true, reason: "unavailable", code: "ai_provider_unavailable" }));
        }
        note("tts_headers_sent");
        const wantsPcm = state.pcm && json.format === "pcm";
        if (wantsPcm) {
          res.writeHead(200, {
            "content-type": "application/octet-stream",
            "x-tts-format": "pcm;rate=24000",
            "x-tts-provider": "openai",
            "cache-control": "no-store",
            "server-timing": `prepare;dur=70, upstream;dur=${state.delays.ttsHeaders - 70}`,
          });
          await sleep(state.delays.ttsFirstByte);
          const total = Math.round(seconds * 24000);
          const step = 2400; // 100 ms of audio per write
          for (let i = 0; i < total; i += step) {
            if (res.destroyed) return;
            if (state.stall.tts && i >= step * 4) return; // 400 ms of audio arrived, then silence on the wire
            if (state.pauseMs && i === step * 6) await sleep(state.pauseMs);
            const n = Math.min(step, total - i);
            const chunk = Buffer.alloc(n * 2);
            for (let k = 0; k < n; k++) {
              chunk.writeInt16LE(Math.round(Math.sin((2 * Math.PI * 220 * (i + k)) / 24000) * 6000), k * 2);
            }
            res.write(chunk);
            await sleep(100 / state.delays.ttsBodyRate);
          }
          return res.end();
        }
        const clip = tone(seconds);
        res.writeHead(200, {
          "content-type": "audio/mpeg",
          "x-tts-format": "mp3",
          "x-tts-provider": "openai",
          "cache-control": "no-store",
          "server-timing": `prepare;dur=70, upstream;dur=${state.delays.ttsHeaders - 70}`,
        });
        await sleep(state.delays.ttsFirstByte);
        // The clip arrives at a realistic pace, not all at once.
        const pieces = 8;
        const size = Math.ceil(clip.length / pieces);
        const total = (seconds * 1000) / state.delays.ttsBodyRate;
        for (let i = 0; i < pieces; i++) {
          if (res.destroyed) return;
          if (state.stall.tts && i >= 2) return; // a quarter of the clip arrived, then nothing
          res.write(clip.subarray(i * size, (i + 1) * size));
          await sleep(total / pieces);
        }
        return res.end();
      }
      if (path.startsWith("/api/") || path.startsWith("/_server")) {
        note("other", { path, method: req.method });
        res.writeHead(200, { "content-type": "application/json" });
        return res.end("{}");
      }
      note("404", { path });
      res.writeHead(404).end();
    } catch (e) {
      note("server_error", { path, message: String(e) });
      try {
        res.writeHead(500).end();
      } catch {
        /* already sent */
      }
    }
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const port = server.address().port;
  return { state, port, origin: `http://127.0.0.1:${port}`, close: () => new Promise((r) => server.close(r)) };
}

/**
 * Opens the Companion page in Chromium with a fake microphone fed from `wav`.
 *   permission: "granted" | "prompt-denied" (the browser refuses until grant() is called)
 *   gestureRequired: true imitates Safari: no sound and no AudioContext before a tap.
 */
export async function openPage({ origin, wav, permission = "granted", gestureRequired = true, query = "", iphone = true, localPrefs = null }) {
  const args = [
    // Headless Chromium cannot show the permission prompt: the fake UI accepts it, and a denied
    // permission is imitated by the page-side switch below (NotAllowedError, as Safari reports it).
    "--use-fake-ui-for-media-stream",
    "--use-fake-device-for-media-stream",
    `--use-file-for-fake-audio-capture=${wav}`,
    gestureRequired ? "--autoplay-policy=document-user-activation-required" : "--autoplay-policy=no-user-gesture-required",
  ];
  const browser = await chromium.launch({ headless: true, args });
  const context = await browser.newContext(
    iphone
      ? {
          viewport: { width: 390, height: 844 },
          deviceScaleFactor: 3,
          isMobile: true,
          hasTouch: true,
          userAgent:
            "Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 RestPilotWebOAuth/1 RestPilotApp/1.0.0",
        }
      : {},
  );
  await context.addInitScript((denied) => {
    window.__micDenied = denied;
    window.__gumCalls = 0;
    // Chromium has no navigator.audioSession (WebKit only). A recording stand-in shows WHEN the
    // page would set the type, relative to its microphone requests; it proves nothing about iOS.
    window.__audioSession = { type: "auto", log: [] };
    try {
      Object.defineProperty(navigator, "audioSession", {
        configurable: true,
        value: {
          get type() {
            return window.__audioSession.type;
          },
          set type(v) {
            window.__audioSession.type = v;
            window.__audioSession.log.push({ at: performance.now(), type: v });
          },
        },
      });
    } catch {
      /* leave it absent */
    }
    // How long sound really left the page (the reply voice goes through one node to the output).
    window.__heardMs = 0;
    const connect = AudioNode.prototype.connect;
    AudioNode.prototype.connect = function (to, ...rest) {
      if (to instanceof AudioDestinationNode && this instanceof WaveShaperNode) {
        const an = this.context.createAnalyser();
        connect.call(this, an);
        const d = new Float32Array(an.fftSize);
        let last = performance.now();
        setInterval(() => {
          const now = performance.now();
          an.getFloatTimeDomainData(d);
          if (this.context.state === "running" && Math.sqrt(d.reduce((n, v) => n + v * v, 0) / d.length) > 0.02)
            window.__heardMs += now - last;
          last = now;
        }, 20);
      }
      return connect.call(this, to, ...rest);
    };
    window.__gumLog = [];
    const real = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
    navigator.mediaDevices.getUserMedia = (c) => {
      window.__gumCalls += 1;
      if (window.__micDenied) return Promise.reject(new DOMException("Permission denied", "NotAllowedError"));
      // Chromium starts the WAV loop from its beginning for every new stream.
      window.__gumAt = performance.now();
      window.__gumLog.push({ at: window.__gumAt, sessionType: window.__audioSession.type });
      return real(c);
    };
  }, permission !== "granted");
  // The first-visit intro sheet is not part of a conversation: mark it seen, as on a returning device.
  await context.addInitScript((prefs) => {
    try {
      window.localStorage.setItem("restpilot.companion.introSeen.v1", "1");
      if (prefs) window.localStorage.setItem("restpilot.companion.localprefs.v1", JSON.stringify(prefs));
    } catch {
      /* storage blocked */
    }
  }, localPrefs);
  const page = await context.newPage();
  const consoleLines = [];
  page.on("console", (m) => consoleLines.push(`[${m.type()}] ${m.text()}`.slice(0, 400)));
  page.on("pageerror", (e) => consoleLines.push(`[pageerror] ${String(e).slice(0, 400)}`));
  await page.goto(`${origin}/companion${query || "?voiceDebug=1"}`);
  await page.getByRole("button", { name: /Start voice conversation/ }).waitFor({ timeout: 15000 });
  return {
    browser,
    context,
    page,
    consoleLines,
    grant: () => page.evaluate(() => { window.__micDenied = false; }),
    deny: () => page.evaluate(() => { window.__micDenied = true; }),
    close: () => browser.close(),
  };
}

/** What the page shows and knows right now. */
export async function snapshot(page) {
  return page.evaluate(() => {
    const rp = window.__rp;
    const q = (sel) => !!document.querySelector(sel);
    const label = (re) =>
      [...document.querySelectorAll("button")].some((b) => re.test(b.getAttribute("aria-label") ?? ""));
    return {
      at: Math.round(performance.now()),
      listening: label(/^Stop recording and send$/),
      speakingButton: label(/^Stop speaking$/),
      sendingStop: label(/^Stop$/),
      micDisabled: !!document.querySelector('button[aria-label="Start voice conversation"][disabled]'),
      deniedBanner: document.body.innerText.includes("Microphone is blocked."),
      needsTap: q('[data-testid="hands-free-needs-tap"]'),
      handsFreeOn: document.body.innerText.includes("Hands-free is on"),
      statusLine: (document.body.innerText.match(/Listening…|Transcribing…|Speaking…|Voice replies on|Voice replies off[^\n]*|Voice unavailable[^\n]*/) ?? [""])[0],
      toasts: [...document.querySelectorAll("[data-sonner-toast]")].map((t) => t.textContent),
      turns: rp.voiceTiming ? rp.voiceTiming.turns().length : -1,
      consent: rp.consentState ? rp.consentState() : null,
      mic: rp.micDiag ? rp.micDiag.get() : null,
      ctx: rp.ctxState ? rp.ctxState() : null,
    };
  });
}

export async function waitFor(page, predicate, { timeout = 20000, every = 50, what = "condition" } = {}) {
  const start = Date.now();
  for (;;) {
    const s = await snapshot(page);
    if (predicate(s)) return s;
    if (Date.now() - start > timeout) {
      const e = new Error(`timeout waiting for ${what}: ${JSON.stringify(s)}`);
      e.snapshot = s;
      throw e;
    }
    await sleep(every);
  }
}

export const micButton = (page) => page.getByRole("button", { name: /Start voice conversation|Stop recording and send/ });

/** Stage durations of every finished turn, from the page's own timing store. */
export async function turnDurations(page) {
  return page.evaluate(() => {
    const rp = window.__rp;
    return rp.voiceTiming.turns().map((t) => ({
      n: t.n,
      kind: t.kind,
      endReason: t.endReason,
      firstOfSession: t.firstOfSession,
      lateCue: !!t.lateCue,
      ttsPath: t.ttsPath ?? null,
      d: rp.durationsOf(t),
    }));
  });
}

export function stats(values) {
  const v = values.filter((x) => typeof x === "number" && Number.isFinite(x)).sort((a, b) => a - b);
  if (!v.length) return { n: 0, median: null, p90: null, min: null, max: null };
  const pct = (p) => {
    const i = (p / 100) * (v.length - 1);
    const lo = Math.floor(i);
    const hi = Math.ceil(i);
    return Math.round(v[lo] + (v[hi] - v[lo]) * (i - lo));
  };
  return { n: v.length, median: pct(50), p90: pct(90), min: v[0], max: v[v.length - 1] };
}

/**
 * Waits until the fake microphone's WAV loop (period `periodMs`, restarted with every new stream)
 * is between `fromMs` and `toMs`, so a tap can be placed in the quiet part just before the next
 * utterance. Returns at once when no stream is open yet (the loop then starts with the tap).
 */
export async function waitLoopPhase(page, periodMs, fromMs, toMs) {
  for (;;) {
    const phase = await page.evaluate((p) => (window.__gumAt === undefined ? null : (performance.now() - window.__gumAt) % p), periodMs);
    if (phase === null || (phase >= fromMs && phase <= toMs)) return phase;
    await sleep(40);
  }
}
