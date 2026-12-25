// Browser voice scenarios for the Companion page (real page code, real Chromium, fake microphone,
// local stand-ins for speech to text / AI / text to speech). No paid call, no account, no customer data.
//
//   node tests/browser-voice/run.mjs <scenario> [--bundle out] [--pcm 1|0] [--turns 10]
//   scenarios: latency-tap, latency-handsfree, denied, silence, taps, barge, pause, long, think,
//              fail-stt, fail-ai, fail-tts, hang-stt, hang-ai, hang-tts, hidden, interrupted, all
//
// Each scenario prints one JSON line starting with RESULT and exits 0 when its checks hold.
import { join } from "node:path";
import { writeFileSync } from "node:fs";
import { HERE, startServer, openPage, snapshot, waitFor, waitLoopPhase, micButton, turnDurations, stats, sleep } from "./lib.mjs";

const argv = process.argv.slice(2);
const scenario = argv[0] ?? "latency-tap";
const opt = (name, dflt) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? argv[i + 1] : dflt;
};
const bundle = opt("bundle", "out");
const pcm = opt("pcm", "1") !== "0";
const turnsWanted = Number(opt("turns", "10"));
const wavOf = (name) => join(HERE, "out", name);
const SHORT_REPLY = "Okay. Let's keep tonight simple and calm.";

async function session({ wav, reply, delays, localPrefs, permission, query }) {
  const srv = await startServer({ pcm, delays });
  srv.state.bundleDir = join(HERE, bundle);
  if (reply) srv.state.reply = reply;
  const s = await openPage({ origin: srv.origin, wav: wavOf(wav), localPrefs, permission, query });
  return {
    ...s,
    srv,
    async end() {
      await s.close();
      await srv.close();
    },
  };
}
const events = (page) =>
  page.evaluate(() =>
    window.__rp.events.map((e) => ({ t: Math.round(e.t), type: e.type.replace("companion:", ""), status: e.detail?.status, reason: e.detail?.reason })),
  );
const replyDone = (page, timeout = 30000) =>
  waitFor(page, (x) => !x.speakingButton && !x.sendingStop && !x.listening && !/Transcribing|Speaking/.test(x.statusLine), { what: "reply finished", timeout });
/** One tap turn: tap, listen, wait for the first reply sound and for the reply to finish. */
async function tapTurn(page, { waitReply = true } = {}) {
  await micButton(page).tap();
  await waitFor(page, (x) => x.listening, { what: "listening", timeout: 8000 });
  await waitFor(page, (x) => !x.listening, { what: "capture end", timeout: 25000 });
  if (!waitReply) return;
  await waitFor(page, (x) => x.speakingButton, { what: "first reply sound", timeout: 20000 });
  await replyDone(page);
}
function summarize(turns) {
  const stageIds = ["endpointing", "upload_prep", "stt_wait", "to_ai", "ai_first_token", "to_tts", "tts_clip", "to_sound", "time_to_first_sound"];
  const out = {};
  for (const id of stageIds) out[id] = stats(turns.map((t) => t.d[id]));
  // What the page itself adds between the user's last word and the first sound, service times excluded.
  out.after_endpoint = stats(turns.map((t) => (t.d.time_to_first_sound ?? NaN) - (t.d.endpointing ?? NaN)));
  return out;
}

const scenarios = {
  /** One turn with every page mark and every stand-in request on one clock (ms after the user's last word). */
  async trace() {
    const s = await session({ wav: "short-loop.wav", reply: SHORT_REPLY });
    try {
      const rows = [];
      for (let i = 0; i < 2; i++) {
        await tapTurn(s.page);
        const t = await s.page.evaluate(() => {
          const turn = window.__rp.voiceTiming.turns().at(-1);
          return { origin: performance.timeOrigin, marks: turn.marks };
        });
        const base = t.origin + t.marks.speech_end;
        const line = Object.entries(t.marks).map(([k, v]) => [Math.round(t.origin + v - base), "page " + k]);
        for (const l of s.srv.state.log) if (l.wall >= base) line.push([Math.round(l.wall - base), "server " + l.kind + (l.chars ? ` (${l.chars} chars)` : "")]);
        s.srv.state.log.length = 0;
        rows.push(line.sort((a, b) => a[0] - b[0]).map(([ms, what]) => `${String(ms).padStart(6)}  ${what}`));
      }
      return { ok: true, timeline: rows };
    } finally {
      await s.end();
    }
  },
  /** N tap-to-talk turns; stage medians and p90 from the page's own timing store. */
  async "latency-tap"() {
    // One short sentence per reply (numbered by the stand-in), so a turn fits two microphone loops.
    const s = await session({ wav: "short-loop.wav", reply: "" });
    try {
      for (let i = 0; i < turnsWanted; i++) {
        // short-loop.wav: 0.3 s quiet, 2.2 s speech, 2.7 s quiet. Tap in the quiet tail so that every
        // turn records the same whole utterance (the quiet window depends on how much was heard).
        await waitLoopPhase(s.page, 5200, 4500, 4800);
        await tapTurn(s.page);
      }
      const turns = await turnDurations(s.page);
      const withSound = turns.filter((t) => t.d.time_to_first_sound !== undefined);
      return { ok: withSound.length === turnsWanted, turns: turns.length, withSound: withSound.length, lateCues: turns.filter((t) => t.lateCue).length, ttsPaths: [...new Set(turns.map((t) => t.ttsPath))], stats: summarize(withSound), warm: summarize(withSound.slice(1)) };
    } finally {
      await s.end();
    }
  },
  /** One tap, then the page keeps listening after each reply (hands-free). */
  async "latency-handsfree"() {
    const s = await session({ wav: "short-loop.wav", reply: SHORT_REPLY, localPrefs: { handsFreeEnabled: true } });
    try {
      await micButton(s.page).tap();
      const deadline = Date.now() + 105000;
      let turns = [];
      while (Date.now() < deadline) {
        turns = await turnDurations(s.page);
        if (turns.filter((t) => t.d.time_to_first_sound !== undefined).length >= turnsWanted) break;
        await sleep(500);
      }
      const snap = await snapshot(s.page);
      const withSound = turns.filter((t) => t.d.time_to_first_sound !== undefined);
      return { ok: withSound.length >= turnsWanted, turns: turns.length, withSound: withSound.length, kinds: [...new Set(turns.map((t) => t.kind))], handsFreeStillOn: snap.handsFreeOn, lateCues: turns.filter((t) => t.lateCue).length, stats: summarize(withSound), warm: summarize(withSound.slice(1)), toasts: snap.toasts };
    } finally {
      await s.end();
    }
  },
  /** Microphone permission refused, then allowed: the big "Tap to talk" picture must work again. */
  async denied() {
    const s = await session({ wav: "short-loop.wav", reply: SHORT_REPLY, permission: "denied" });
    try {
      const avatar = s.page.getByRole("button", { name: /^Tap to talk/ });
      await avatar.tap();
      const blocked = await waitFor(s.page, (x) => x.deniedBanner, { what: "blocked banner", timeout: 5000 });
      const gumCallsDenied = await s.page.evaluate(() => window.__gumCalls);
      // Still refused: another tap must not pretend to listen.
      await avatar.tap();
      await sleep(600);
      const stillBlocked = await snapshot(s.page);
      // The user allows the microphone (iOS Settings, or the prompt) and taps the picture again.
      await s.grant();
      await avatar.tap();
      let viaAvatar = true;
      try {
        await waitFor(s.page, (x) => x.listening, { what: "listening after grant (avatar tap)", timeout: 5000 });
      } catch {
        viaAvatar = false;
      }
      // The small mic button next to the message box.
      let viaMicButton = viaAvatar;
      if (!viaAvatar) {
        await micButton(s.page).tap().catch(() => undefined);
        try {
          await waitFor(s.page, (x) => x.listening, { what: "listening after grant (mic button)", timeout: 5000 });
          viaMicButton = true;
        } catch {
          viaMicButton = false;
        }
      }
      const after = await snapshot(s.page);
      return { ok: blocked.deniedBanner && !stillBlocked.listening && viaAvatar, bannerShown: blocked.deniedBanner, listeningWhileRefused: stillBlocked.listening, avatarTapWorksAfterGrant: viaAvatar, micButtonWorksAfterGrant: viaMicButton, gumCallsWhileRefused: gumCallsDenied, gumCallsTotal: await s.page.evaluate(() => window.__gumCalls), bannerGoneAfterGrant: !after.deniedBanner };
    } finally {
      await s.end();
    }
  },
  /** The user taps and says nothing: the page must stop listening, say so, and be ready again. */
  async silence() {
    const s = await session({ wav: "quiet.wav" });
    try {
      await micButton(s.page).tap();
      await waitFor(s.page, (x) => x.listening, { what: "listening", timeout: 8000 });
      const t0 = Date.now();
      const seen = new Set();
      let endedAfterMs = null;
      let final = null;
      while (Date.now() - t0 < 20000) {
        final = await snapshot(s.page);
        final.toasts.forEach((t) => seen.add(t));
        if (!final.listening && endedAfterMs === null) endedAfterMs = Date.now() - t0;
        const busy = final.listening || final.micDisabled || final.sendingStop || /Transcribing/.test(final.statusLine);
        if (!busy && endedAfterMs !== null && Date.now() - t0 > endedAfterMs + 1200) break;
        await sleep(100);
      }
      const told = [...seen].some((t) => /didn't hear anything/i.test(t ?? ""));
      const aiCalls = s.srv.state.log.filter((l) => l.kind === "ai").length;
      return { ok: endedAfterMs !== null && !final.listening && !final.micDisabled && told && aiCalls === 0, listeningEndedAfterMs: endedAfterMs, toldTheUser: told, toasts: [...seen], sttCalls: s.srv.state.log.filter((l) => l.kind === "stt").length, aiCalls, statusLine: final.statusLine };
    } finally {
      await s.end();
    }
  },
  /** Five quick taps on the mic, then one normal turn. */
  async taps() {
    const s = await session({ wav: "short-loop.wav", reply: SHORT_REPLY });
    try {
      for (let i = 0; i < 5; i++) {
        await micButton(s.page).tap({ timeout: 2000 }).catch(() => undefined);
        await sleep(60);
      }
      await sleep(3500);
      const mid = await snapshot(s.page);
      // Whatever the taps left behind, the page must settle and the next turn must work.
      await waitFor(s.page, (x) => !x.micDisabled && !x.sendingStop && !/Transcribing/.test(x.statusLine), { what: "settled after taps", timeout: 30000 });
      if ((await snapshot(s.page)).listening) await micButton(s.page).tap();
      await replyDone(s.page, 30000).catch(() => undefined);
      const before = s.srv.state.log.filter((l) => l.kind === "stt").length;
      const tapUploads = s.srv.state.log.filter((l) => l.kind === "stt").map((l) => Math.round(((l.bytes - 300) / 32000) * 100) / 100);
      const aiFromTaps = s.srv.state.log.filter((l) => l.kind === "ai").length;
      await tapTurn(s.page);
      const after = s.srv.state.log.filter((l) => l.kind === "stt").length;
      const final = await snapshot(s.page);
      // Double taps in the quiet before any word: nothing may be transcribed or sent to the AI.
      return { ok: before === 0 && aiFromTaps === 0 && after === before + 1 && !final.listening && !final.micDisabled, midState: { listening: mid.listening, status: mid.statusLine }, sttCallsFromTaps: before, secondsUploadedByTaps: tapUploads, aiCallsFromTaps: aiFromTaps, sttCallsNextTurn: after - before, gumCalls: await s.page.evaluate(() => window.__gumCalls) };
    } finally {
      await s.end();
    }
  },
  /** The user taps the mic while the reply is being spoken. */
  async barge() {
    const s = await session({ wav: "short-loop.wav" });
    try {
      await micButton(s.page).tap();
      await waitFor(s.page, (x) => x.listening, { what: "listening" });
      await waitFor(s.page, (x) => x.speakingButton, { what: "first reply sound", timeout: 25000 });
      await sleep(1200);
      const t0 = Date.now();
      await micButton(s.page).tap();
      const listening = await waitFor(s.page, (x) => x.listening, { what: "listening after barge-in", timeout: 5000 });
      const bargeMs = Date.now() - t0;
      const stillSpeaking = listening.speakingButton;
      s.srv.state.reply = SHORT_REPLY;
      await waitFor(s.page, (x) => !x.listening, { what: "capture end", timeout: 25000 });
      await waitFor(s.page, (x) => x.speakingButton, { what: "second reply sound", timeout: 20000 });
      await replyDone(s.page);
      const ev = await events(s.page);
      const turns = await turnDurations(s.page);
      return { ok: !stillSpeaking && turns.length === 2 && turns[1].d.time_to_first_sound !== undefined, bargeToListeningMs: bargeMs, replyStillAudibleWhileListening: stillSpeaking, turns: turns.length, secondTurnFirstSoundMs: turns[1]?.d.time_to_first_sound ?? null, statusEvents: ev.filter((e) => e.type === "voice-status").map((e) => e.status + (e.reason ? ":" + e.reason : "")) };
    } finally {
      await s.end();
    }
  },
  /** A sentence with a 1.3 s pause in the middle must arrive as ONE recording. */
  async pause() {
    const s = await session({ wav: "pause-loop.wav", reply: SHORT_REPLY });
    try {
      // Start in the quiet part of the loop so the whole sentence is inside one capture.
      await sleep(6200);
      await micButton(s.page).tap();
      await waitFor(s.page, (x) => x.listening, { what: "listening" });
      await waitFor(s.page, (x) => !x.listening, { what: "capture end", timeout: 25000 });
      await sleep(1200);
      const stt = s.srv.state.log.filter((l) => l.kind === "stt");
      const seconds = stt.length ? (stt[0].bytes - 300) / 32000 : 0;
      const turns = await turnDurations(s.page);
      // 1.2 s + 1.3 s pause + 1.6 s = 4.1 s of sentence (plus up to 1 s of kept edges).
      return { ok: stt.length === 1 && seconds > 3.9, uploads: stt.length, uploadedSeconds: Math.round(seconds * 10) / 10, endReason: turns[0]?.endReason };
    } finally {
      await s.end();
    }
  },
  /** 19 s of continuous speech: the 15 s limit on speech still applies. */
  async long() {
    const s = await session({ wav: "long-loop.wav", reply: SHORT_REPLY });
    try {
      await sleep(21500); // tap in the quiet tail, just before the next 19 s of speech
      await micButton(s.page).tap();
      await waitFor(s.page, (x) => x.listening, { what: "listening" });
      const t0 = Date.now();
      await waitFor(s.page, (x) => !x.listening, { what: "capture end", timeout: 40000 });
      const listenedMs = Date.now() - t0;
      await sleep(1500);
      const stt = s.srv.state.log.filter((l) => l.kind === "stt");
      const seconds = stt.length ? (stt[0].bytes - 300) / 32000 : 0;
      const turns = await turnDurations(s.page);
      // Speech itself stays limited to 15 s (the cost limit per turn): exactly that much is sent.
      return { ok: stt.length === 1 && seconds >= 14.5 && seconds <= 15.8 && turns[0]?.endReason === "max_length", spokenSeconds: 19, uploadedSeconds: Math.round(seconds * 10) / 10, listenedMs, endReason: turns[0]?.endReason ?? null, uploads: stt.length };
    } finally {
      await s.end();
    }
  },
  /** The user taps, thinks for 6 s, then speaks for 11 s. */
  async think() {
    const s = await session({ wav: "think-loop.wav", reply: SHORT_REPLY });
    try {
      await sleep(21000); // 1 s before the loop restarts with its 6 s of quiet
      await micButton(s.page).tap();
      await waitFor(s.page, (x) => x.listening, { what: "listening" });
      const t0 = Date.now();
      await waitFor(s.page, (x) => !x.listening, { what: "capture end", timeout: 40000 });
      const listenedMs = Date.now() - t0;
      await sleep(1500);
      const stt = s.srv.state.log.filter((l) => l.kind === "stt");
      const seconds = stt.length ? (stt[0].bytes - 300) / 32000 : 0;
      const turns = await turnDurations(s.page);
      return { ok: stt.length === 1 && seconds >= 10.5, spokenSeconds: 11, uploadedSeconds: Math.round(seconds * 10) / 10, listenedMs, endReason: turns[0]?.endReason ?? null, uploads: stt.length };
    } finally {
      await s.end();
    }
  },
  /** A service answers with an error once; the next turn must work. */
  async "fail-stt"() {
    return failOnce("stt");
  },
  async "fail-ai"() {
    return failOnce("ai");
  },
  async "fail-tts"() {
    return failOnce("tts");
  },
  /** A service never answers. The page must not stay stuck. */
  async "hang-stt"() {
    return hang("stt");
  },
  async "hang-ai"() {
    return hang("ai");
  },
  async "hang-tts"() {
    return hang("tts");
  },
  /** The app goes to the background while listening, then comes back. */
  async hidden() {
    const s = await session({ wav: "short-loop.wav", reply: SHORT_REPLY });
    try {
      await micButton(s.page).tap();
      await waitFor(s.page, (x) => x.listening, { what: "listening" });
      await setVisibility(s.page, "hidden");
      await sleep(600);
      const away = await snapshot(s.page);
      await sleep(2500);
      await setVisibility(s.page, "visible");
      await sleep(500);
      const sttWhileAway = s.srv.state.log.filter((l) => l.kind === "stt").length;
      await tapTurn(s.page);
      const turns = await turnDurations(s.page);
      return { ok: !away.listening && sttWhileAway === 0 && turns.some((t) => t.d.time_to_first_sound !== undefined), listeningWhileHidden: away.listening, uploadsWhileHidden: sttWhileAway, nextTurnFirstSoundMs: turns.at(-1)?.d.time_to_first_sound ?? null };
    } finally {
      await s.end();
    }
  },
  /** The phone pauses page audio (a call, Siri) during a reply; then the user taps again. */
  async interrupted() {
    const s = await session({ wav: "short-loop.wav" });
    try {
      await micButton(s.page).tap();
      await waitFor(s.page, (x) => x.listening, { what: "listening" });
      await waitFor(s.page, (x) => x.speakingButton, { what: "first reply sound", timeout: 25000 });
      await sleep(800);
      await s.page.evaluate(() => window.__rp.ctx().suspend());
      const t0 = Date.now();
      // The page gets no gesture: it may try to resume by itself (Chromium allows it, iOS may not).
      let settled = null;
      try {
        settled = await waitFor(s.page, (x) => !x.speakingButton && !/Speaking/.test(x.statusLine), { what: "reply ended after interruption", timeout: 30000 });
      } catch (e) {
        settled = e.snapshot;
      }
      const settleMs = Date.now() - t0;
      s.srv.state.reply = SHORT_REPLY;
      await sleep(300);
      let next = true;
      try {
        await tapTurn(s.page);
      } catch {
        next = false;
      }
      const turns = await turnDurations(s.page);
      return { ok: next && !settled.speakingButton, speakingStuck: settled.speakingButton, settledAfterMs: settleMs, ctxAfter: settled.ctx, nextTurnWorked: next, turns: turns.length };
    } finally {
      await s.end();
    }
  },
};

async function setVisibility(page, state) {
  await page.evaluate((st) => {
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => st });
    Object.defineProperty(document, "hidden", { configurable: true, get: () => st === "hidden" });
    document.dispatchEvent(new Event("visibilitychange"));
    if (st === "hidden") window.dispatchEvent(new Event("pagehide"));
    else window.dispatchEvent(new Event("pageshow"));
  }, state);
}

async function failOnce(name) {
  const s = await session({ wav: "short-loop.wav", reply: SHORT_REPLY });
  try {
    s.srv.state.fail[name] = name === "tts" ? { status: 502, times: 2 } : 503;
    const seen = new Set();
    await micButton(s.page).tap();
    await waitFor(s.page, (x) => x.listening, { what: "listening" });
    const t0 = Date.now();
    let settled = null;
    while (Date.now() - t0 < 30000) {
      const x = await snapshot(s.page);
      x.toasts.forEach((t) => seen.add(t));
      const busy = x.listening || x.sendingStop || x.micDisabled || x.speakingButton || /Transcribing|Speaking/.test(x.statusLine);
      if (!busy && Date.now() - t0 > 6000) {
        settled = x;
        break;
      }
      await sleep(100);
    }
    const ev1 = await events(s.page);
    let next = true;
    let nextError = null;
    try {
      await tapTurn(s.page);
    } catch (e) {
      next = false;
      nextError = e.message.slice(0, 200);
    }
    const turns = await turnDurations(s.page);
    return { ok: !!settled && next, settledAfterMs: settled ? Date.now() - t0 : null, toasts: [...seen], statusEvents: ev1.filter((e) => e.type === "voice-status").map((e) => e.status + (e.reason ? ":" + e.reason : "")), nextTurnWorked: next, nextError, nextTurnFirstSoundMs: turns.at(-1)?.d.time_to_first_sound ?? null };
  } finally {
    await s.end();
  }
}

async function hang(name) {
  const s = await session({ wav: "short-loop.wav", reply: SHORT_REPLY });
  try {
    s.srv.state.hang[name] = true;
    const seen = new Set();
    await micButton(s.page).tap();
    await waitFor(s.page, (x) => x.listening, { what: "listening" });
    await waitFor(s.page, (x) => !x.listening, { what: "capture end", timeout: 25000 });
    const t0 = Date.now();
    let freeAfter = null;
    let last = null;
    const limit = Number(opt("wait", "45000"));
    while (Date.now() - t0 < limit) {
      last = await snapshot(s.page);
      last.toasts.forEach((t) => seen.add(t));
      const busy = last.sendingStop || last.micDisabled || /Transcribing/.test(last.statusLine);
      if (!busy) {
        freeAfter = Date.now() - t0;
        break;
      }
      await sleep(200);
    }
    // After the page gave up (or the user waited), the service works again: can the user talk?
    s.srv.state.hang = {};
    let next = true;
    let nextError = null;
    if (freeAfter === null) {
      next = false;
      nextError = `still busy after ${limit} ms: status="${last.statusLine}" micDisabled=${last.micDisabled} stopShown=${last.sendingStop}`;
    } else {
      try {
        await sleep(400);
        await tapTurn(s.page);
      } catch (e) {
        next = false;
        nextError = e.message.slice(0, 200);
      }
    }
    return { ok: freeAfter !== null && next, service: name, pageFreeAfterMs: freeAfter, toasts: [...seen], nextTurnWorked: next, nextError };
  } finally {
    await s.end();
  }
}

const names = scenario === "all" ? Object.keys(scenarios) : scenario.split(",");
for (const name of names) {
  if (!scenarios[name]) {
    console.error(`unknown scenario: ${name}`);
    process.exit(2);
  }
}
// --parallel N runs N scenarios at a time (fine for pass/fail checks; measure latency alone).
const parallel = Math.max(1, Number(opt("parallel", "1")));
let failed = 0;
const results = {};
const queue = [...names];
async function worker() {
  for (;;) {
    const name = queue.shift();
    if (!name) return;
    const started = Date.now();
    let result;
    try {
      result = await scenarios[name]();
    } catch (e) {
      result = { ok: false, error: String(e.message ?? e).slice(0, 600) };
    }
    result.seconds = Math.round((Date.now() - started) / 100) / 10;
    results[name] = result;
    if (!result.ok) failed++;
    console.log(`RESULT ${name} ${result.ok ? "PASS" : "FAIL"} ${JSON.stringify(result)}`);
  }
}
await Promise.all(Array.from({ length: parallel }, worker));
const save = opt("save", null);
if (save) writeFileSync(save, JSON.stringify({ bundle, pcm, results }, null, 1));
process.exit(failed ? 1 : 0);
