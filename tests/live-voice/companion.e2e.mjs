// Talking on the Companion page against the stand-in services, in an iPhone-sized browser.
//   node tests/live-voice/companion.e2e.mjs <site> <database stand-in> <consent.json> [conversations] [provider port]
// The microphone is a recorded question; everything after it (page, server, WebRTC, sound) is real.
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE ?? "playwright");
import { readFileSync } from "node:fs";
import { startProvider } from "./provider.mjs";
const [site, sb, consentFile, count = "10", port = "5400"] = process.argv.slice(2);
const consent = JSON.parse(readFileSync(consentFile, "utf8"));
consent.ai_data_sharing = /AI_CONSENT_VERSION = "([^"]+)"/.exec(
  readFileSync(new URL("../../src/lib/ai/consent.ts", import.meta.url), "utf8"),
)[1];
const br = await chromium.launch({
  args: [
    "--no-sandbox",
    "--autoplay-policy=user-gesture-required",
    "--disable-features=WebRtcHideLocalIpsWithMdns",
  ],
});
const prov = await startProvider(br, { port: +port, answerMs: 2700, thinkMs: 700 });
prov.state.textLateMs = 500; // the text of an answer behind its sound
const post = (p, b) =>
  fetch(sb + p, { method: "POST", body: JSON.stringify(b) }).then((r) => r.json());
let failed = 0;
const check = (name, ok, more = "") => {
  if (!ok) failed++;
  console.log(ok ? "PASS" : "FAIL", name, more);
};
await fetch(`${sb}/__tester?v=1`);

async function open({ handsFree = false, mic = "ok", wait, headphones = false } = {}) {
  const email = `talk${Date.now()}@example.test`;
  await post("/auth/v1/signup", { email, password: "abcdefgh1" });
  const session = await post("/auth/v1/verify", { email, token: "123456" });
  await post("/rest/v1/user_prefs", { user_id: session.user.id, consent_json: consent });
  const asked = [];
  const c = await br.newContext({
    viewport: { width: 393, height: 852 },
    isMobile: true,
    hasTouch: true,
    bypassCSP: true,
    serviceWorkers: "block",
  });
  await c.route("**/*", async (r) => {
    const q = r.request();
    const u = q.url();
    if (!u.startsWith(sb)) return /127\.0\.0\.1|^data:|^blob:/.test(u) ? r.continue() : r.abort();
    const headers = { ...q.headers() };
    delete headers.host;
    delete headers["content-length"];
    const x = await fetch(u, { method: q.method(), headers, body: q.postData() || undefined });
    const back = Object.fromEntries(x.headers);
    delete back["content-length"];
    return r.fulfill({ status: x.status, headers: back, body: Buffer.from(await x.arrayBuffer()) });
  });
  // Typed messages outside of a talk: the answer in writing, and its sound.
  await c.route("**/api/ai", (r) => {
    asked.push("text answer");
    const e = { choices: [{ delta: { content: "Written answer." }, finish_reason: "stop" }] };
    return r.fulfill({
      headers: { "content-type": "text/event-stream" },
      body: `data: ${JSON.stringify(e)}\n\ndata: [DONE]\n\n`,
    });
  });
  await c.route("**/api/stt", (r) => r.fulfill({ json: { text: "And tomorrow?" } }));
  await c.route("**/api/tts", (r) =>
    r.fulfill({
      headers: { "content-type": "audio/mpeg", "x-tts-provider": "openai" },
      body: readFileSync(new URL("../../public/lab/nap.mp3", import.meta.url)),
    }),
  );
  await c.addInitScript(
    ([s, handsFree, mic, headphones]) => {
      localStorage.setItem("restpilot.testVoice", "B"); // remembered from before; it must not matter
      // Every message that ever appears over the page.
      window.toasts = [];
      new MutationObserver((list) => {
        for (const m of list)
          for (const n of m.addedNodes)
            if (n.matches?.("[data-sonner-toast]")) window.toasts.push(n.textContent);
      }).observe(document, { childList: true, subtree: true });
      localStorage.setItem("sb-127-auth-token", JSON.stringify(s));
      const probe = (window.probe = { mics: [], handsFree, loudAt: null, quietAt: null });
      navigator.mediaDevices.getUserMedia = async () => {
        if (mic !== "ok") throw new DOMException("no", mic);
        if (probe.micMs) await new Promise((r) => setTimeout(r, probe.micMs));
        const ctx = (probe.ctx ??= new AudioContext());
        await ctx.resume();
        const out = ctx.createMediaStreamDestination();
        const zeros = ctx.createConstantSource();
        zeros.offset.value = probe.dead ? 0 : 1e-5; // a real microphone is never quite silent
        zeros.connect(out);
        zeros.start();
        probe.out = out;
        probe.mics.push(out.stream.getAudioTracks()[0]);
        // Somebody who starts to talk without looking at the screen.
        if (probe.atOnce) setTimeout(() => void probe.ask(), probe.atOnce);
        return out.stream;
      };
      if (headphones) {
        const all = ["phone", "headphones"].map((label) => ({ kind: "audiooutput", label }));
        navigator.mediaDevices.enumerateDevices = async () => [...all];
        probe.unplug = () => {
          all.pop();
          navigator.mediaDevices.dispatchEvent(new Event("devicechange"));
        };
      }
      probe.ask = async () => {
        const file = await (await fetch("/lab/nap.mp3")).arrayBuffer();
        const source = probe.ctx.createBufferSource();
        source.buffer = await probe.ctx.decodeAudioData(file);
        source.connect(probe.out);
        probe.loudAt = null;
        source.start();
        await new Promise((r) => (source.onended = r));
        probe.askedAt = performance.now();
      };
      const Real = window.RTCPeerConnection;
      window.RTCPeerConnection = class extends Real {
        constructor(...a) {
          super(...a);
          this.addEventListener("track", (e) => {
            const ctx = probe.ctx;
            const an = ctx.createAnalyser();
            ctx.createMediaStreamSource(new MediaStream([e.track])).connect(an);
            const d = new Float32Array(an.fftSize);
            const t = setInterval(() => {
              if (this.connectionState === "closed") return clearInterval(t);
              an.getFloatTimeDomainData(d);
              const audio = [...document.querySelectorAll("audio")].find((x) => x.srcObject);
              const heard = audio && !audio.paused && !audio.muted;
              if (heard && Math.sqrt(d.reduce((n, v) => n + v * v, 0) / d.length) > 0.01) {
                probe.loudAt ??= performance.now();
                probe.quietAt = performance.now();
              }
            }, 20);
          });
        }
      };
    },
    [session, handsFree, mic, headphones],
  );
  const p = await c.newPage();
  const errors = [];
  p.on("request", (r) => asked.push(r.url()));
  p.on("pageerror", (e) => errors.push(String(e).slice(0, 200)));
  await p.goto(`${site}/companion`);
  if (wait) await wait(p);
  else {
    await p.locator("[data-companion-composer]").waitFor({ timeout: 60_000 });
    await p.getByRole("button", { name: "Start voice conversation" }).waitFor({ timeout: 60_000 });
  }
  await p.waitForTimeout(2500);
  // First-visit sheet, cookie note.
  for (const name of [
    /^(got it|maybe later|not now|skip|close|done)$/i,
    /reject|decline|only necessary|necessary only/i,
  ]) {
    const b = p.getByRole("button", { name }).first();
    if (await b.isVisible().catch(() => false)) await b.tap().catch(() => undefined);
  }
  if (handsFree) await p.locator("#hands-free-toggle").tap();
  return { p, c, errors, asked, user: session.user.id };
}
const mic = (p, name) => p.getByRole("button", { name }).tap();
const says = (p, t) => p.getByText(t, { exact: true }).first().waitFor({ timeout: 20_000 });
const median = (v) => [...v].sort((a, b) => a - b)[v.length >> 1];
const starts = () => prov.log.filter((l) => l.what === "start").length;
// Calls that were hung up; the page and the server may both do it for the same one.
const closes = () =>
  new Set(prov.log.filter((l) => /hangup|session.close/.test(l.what)).map((l) => l.id)).size;

if (process.env.START) {
  const { startScenes } = await import("./start.mjs");
  await startScenes({ open, prov, sb, check, median, mic, says, starts, closes, count: +count });
  await prov.close();
  await br.close();
  console.log(failed ? `${failed} FAILED` : "ALL PASSED");
  process.exit(failed ? 1 : 0);
}

for (const handsFree of +count ? [false, true] : []) {
  const name = handsFree ? "hands-free" : "tap to talk";
  const { p, c, errors } = await open({ handsFree });
  const times = [];
  let good = 0;
  for (let i = 0; i < +count; i++) {
    try {
      await mic(p, "Start voice conversation");
      for (let n = 0; n < 2; n++) {
        if (n && !handsFree) {
          await says(p, "Tap the mic to go on");
          await mic(p, "Talk again");
        }
        await says(p, "Listening…");
        await p.evaluate(() => window.probe.ask());
        await p.waitForFunction(() => window.probe.loudAt !== null, null, { timeout: 15_000 });
        times.push(await p.evaluate(() => Math.round(window.probe.loudAt - window.probe.askedAt)));
        await p.waitForFunction(() => performance.now() - window.probe.quietAt > 1500, null, {
          timeout: 15_000,
        });
        const heard = await p.evaluate(() => window.probe.quietAt - window.probe.loudAt);
        if (heard < 2500) throw new Error(`answer cut after ${heard} ms`);
      }
      if (handsFree) await mic(p, "End voice conversation");
      else
        await p
          .getByRole("button", { name: "Start voice conversation" })
          .waitFor({ timeout: 20_000 });
      await p.waitForTimeout(600);
      const live = await p.evaluate(
        () => window.probe.mics.filter((t) => t.readyState === "live").length,
      );
      if (live) throw new Error(`${live} microphones still open`);
      good++;
    } catch (e) {
      console.log(name, i + 1, String(e).slice(0, 300));
      await p.screenshot({
        path: `${process.env.SHOTS ?? "."}/fail-${name.replace(/ /g, "-")}-${i + 1}.png`,
      });
      break;
    }
  }
  check(
    `${name}: ${good} of ${count} conversations of two questions`,
    good === +count,
    `median ${median(times)} ms`,
  );
  if (process.env.SHOTS)
    await p.screenshot({
      path: `${process.env.SHOTS}/companion-${handsFree ? "handsfree" : "tap"}.png`,
    });
  check(`${name}: page errors`, errors.length === 0, errors.join(" "));
  check(`${name}: every call is closed`, starts() === closes(), `${starts()} ${closes()}`);
  await c.close();
}

// Answers of 30 s with a pause of 2.5 s in the middle, three in a row.
if (process.env.LONG) {
  const { opts, reply } = prov.state;
  prov.state.opts = { ...opts, answerMs: 30_000, holeMs: 2500 };
  prov.state.reply = "Sleep before you go, and dim the lights. ".repeat(10);
  {
    for (const handsFree of [false, true]) {
      const { p, c } = await open({ handsFree });
      const heard = [];
      try {
        await mic(p, "Start voice conversation");
        for (let n = 0; n < 3; n++) {
          if (n && !handsFree) {
            await says(p, "Tap the mic to go on");
            await mic(p, "Talk again");
          }
          await says(p, "Listening…");
          await p.evaluate(() => window.probe.ask());
          await p.waitForFunction(() => window.probe.loudAt !== null, null, { timeout: 15_000 });
          await p.waitForFunction(() => performance.now() - window.probe.quietAt > 3500, null, {
            timeout: 60_000,
          });
          heard.push(
            await p.evaluate(() => Math.round(window.probe.quietAt - window.probe.loudAt)),
          );
        }
      } catch (e) {
        console.log(String(e).slice(0, 300));
      }
      check(
        `${handsFree ? "hands-free" : "tap"}: three answers of 30 s are heard to their end`,
        heard.length === 3 && heard.every((ms) => ms > 29_000),
        heard.join(" "),
      );
      await c.close();
    }
  }
  Object.assign(prov.state, { opts, reply });
}

for (const late of [0, 1500]) {
  prov.state.textLateMs = late;
  const { p, c } = await open();
  await mic(p, "Start voice conversation");
  await says(p, "Listening…");
  await p.evaluate(() => window.probe.ask());
  await p.waitForFunction(() => window.probe.loudAt !== null, null, { timeout: 15_000 });
  await p.waitForTimeout(700);
  await mic(p, "Talk again");
  await p.waitForTimeout(300);
  await p.evaluate(() => (window.probe.loudAt = null));
  await p.waitForTimeout(2500);
  const rest = await p.evaluate(() => window.probe.loudAt);
  await p.evaluate(() => window.probe.ask());
  await p.waitForFunction(() => window.probe.loudAt !== null, null, { timeout: 15_000 });
  await p.waitForFunction(() => performance.now() - window.probe.quietAt > 1500, null, {
    timeout: 15_000,
  });
  const heard = await p.evaluate(() => Math.round(window.probe.quietAt - window.probe.loudAt));
  check(
    `tap into an answer, text ${late} ms late: the rest is silent, the next answer is heard whole`,
    rest === null && heard > 2500,
    `${heard} of 2700 ms`,
  );
  await c.close();
}
prov.state.textLateMs = 500;
{
  const { p, c } = await open({ handsFree: true });
  await mic(p, "Start voice conversation");
  await says(p, "Listening…");
  await p.evaluate(() => {
    Object.defineProperty(document, "visibilityState", { value: "hidden", configurable: true });
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await p.waitForTimeout(2500);
  check(
    "phone locked: microphone closed, call closed",
    (await p.evaluate(() => window.probe.mics.every((t) => t.readyState === "ended"))) &&
      starts() === closes(),
  );
  await c.close();
}
{
  prov.state.heard = "I want to kill myself";
  const { p, c, user } = await open({ handsFree: true });
  const before = prov.log.filter((l) => l.what === "answer").length;
  await mic(p, "Start voice conversation");
  await says(p, "Listening…");
  await p.evaluate(() => window.probe.ask());
  await p.getByText("988").first().waitFor({ timeout: 15_000 });
  await p.waitForTimeout(1500);
  const rows = JSON.stringify((await (await fetch(`${sb}/__state`)).json()).T);
  check(
    "crisis: help is on the screen, the call is over, nothing is stored",
    starts() === closes() && !rows.includes("kill myself"),
    `answers begun ${prov.log.filter((l) => l.what === "answer").length - before} ${user ? "" : "?"}`,
  );
  if (process.env.SHOTS) await p.screenshot({ path: `${process.env.SHOTS}/companion-crisis.png` });
  prov.state.heard = "When should I nap?";
  await c.close();
}
{
  const { p, c } = await open({ mic: "NotAllowedError" });
  const n = starts();
  await mic(p, "Start voice conversation");
  await p.getByText("Microphone is blocked.").waitFor({ timeout: 10_000 });
  check(
    "microphone refused: said plainly, no call; typing still works",
    starts() === n && (await p.getByPlaceholder("Type a message").isEnabled()),
  );
  await c.close();
}
{
  prov.state.refuse = { direct: 503, gateway: 503 };
  const { p, c } = await open();
  await mic(p, "Start voice conversation");
  await p
    .getByText("The live voice could not start: the voice service refused (503")
    .first()
    .waitFor({ timeout: 10_000 });
  check(
    "voice service down: one plain sentence, microphone closed",
    await p.evaluate(() => window.probe.mics.every((t) => t.readyState === "ended")),
  );
  await c.close();
}
prov.state.refuse = {};
{
  const { p, c } = await open({ handsFree: true });
  await mic(p, "Start voice conversation");
  await says(p, "Listening…");
  await p.evaluate(() => window.probe.ask());
  await p.waitForFunction(() => window.probe.loudAt !== null, null, { timeout: 15_000 });
  // A second page of the same account takes over: never "somewhere else". One call at a time.
  const q = await c.newPage();
  await q.goto(`${site}/companion`);
  await q.locator("[data-companion-composer]").waitFor({ timeout: 60_000 });
  await q.waitForTimeout(1500);
  await mic(q, "Start voice conversation");
  await says(q, "Listening…");
  await q.evaluate(() => window.probe.ask());
  await q.waitForFunction(() => window.probe.loudAt !== null, null, { timeout: 15_000 });
  await p.waitForFunction(() => window.probe.mics.every((t) => t.readyState === "ended"), null, {
    timeout: 20_000,
  });
  check("a second talk of the same account takes over, and the first one ends", true);
  await c.close();
}
{
  // Talking and typing in one conversation, in every order, twice in a row, in one page.
  const { typedReply } = prov.state;
  const { p, c, errors, asked, user } = await open();
  const base = starts() - closes();
  const type = async (text) => {
    await p.getByPlaceholder("Type a message").fill(text);
    await p.getByRole("button", { name: "Send", exact: true }).tap();
  };
  const ask = async () => {
    await says(p, "Listening…");
    await p.evaluate(() => window.probe.ask());
    await p.waitForFunction(() => window.probe.loudAt !== null, null, { timeout: 15_000 });
  };
  const count = (t) => p.getByText(t, { exact: true }).count();
  const shows = async (t, n) => {
    await p.waitForFunction(
      ([t, n]) => document.querySelector('[role="log"]').innerText.split(t).length > n,
      [t, n],
      { timeout: 15_000 },
    );
  };
  const quiet = () =>
    p.waitForFunction(() => performance.now() - window.probe.quietAt > 1500, null, {
      timeout: 20_000,
    });
  let spoken = 0;
  let written = 0;
  const step = async (name, work) => {
    let ok = true;
    let why = "";
    try {
      await work();
    } catch (e) {
      ok = false;
      why = String(e).slice(0, 200);
      await p.screenshot({ path: `${process.env.SHOTS ?? "."}/fail-type.png` });
    }
    const over = await p.evaluate(() => window.toasts);
    check(name, ok && over.length === 0, [why, ...over].join(" "));
  };
  for (const round of [1, 2]) {
    await step(`${round}. talk, type, talk: the same voice answers all three`, async () => {
      await mic(p, "Start voice conversation");
      await ask();
      await says(p, "Tap the mic to go on");
      await p.evaluate(() => (window.probe.loudAt = null));
      await type("And coffee?");
      await shows(typedReply, ++spoken);
      await p.waitForFunction(() => window.probe.loudAt !== null, null, { timeout: 15_000 });
      if (process.env.SHOTS && round === 1)
        await p.screenshot({ path: `${process.env.SHOTS}/companion-typed-in-talk.png` });
      await says(p, "Tap the mic to go on");
      await mic(p, "Talk again");
      await ask();
    });
    await step(
      `${round}. type during an answer: it stops, and the typed one is answered`,
      async () => {
        await type("Shorter, please.");
        await shows(typedReply, ++spoken);
        await says(p, "Tap the mic to go on");
        await quiet();
        await p
          .getByRole("button", { name: "Start voice conversation" })
          .waitFor({ timeout: 20_000 });
      },
    );
    await step(
      `${round}. type while it connects: answered in writing; then a talk starts`,
      async () => {
        await mic(p, "Start voice conversation");
        await p.getByRole("button", { name: "Cancel" }).waitFor({ timeout: 5000 });
        await type("Are you there?");
        await shows("Written answer.", ++written);
        await mic(p, "Start voice conversation"); // also while the written answer is being read out
        await ask();
        await quiet();
      },
    );
    await step(`${round}. leave in the middle of a talk and come back: a talk starts`, async () => {
      await p.locator("[data-bottom-nav]").getByText("Home").tap();
      await p.waitForURL(/dashboard/, { timeout: 30_000 });
      await p.waitForTimeout(1000);
      await p.locator("[data-bottom-nav]").getByText("Companion").tap();
      await p.locator("[data-companion-composer]").waitFor({ timeout: 30_000 });
      await mic(p, "Start voice conversation");
      await ask();
      await p
        .getByRole("button", { name: "Start voice conversation" })
        .waitFor({ timeout: 20_000 });
      spoken = written = 0; // a new conversation
    });
    await step(`${round}. hands-free on, talk, type, talk, off, type`, async () => {
      await p.locator("#hands-free-toggle").tap();
      await mic(p, "Start voice conversation");
      await ask();
      await quiet();
      await type("And coffee?");
      await shows(typedReply, ++spoken);
      await quiet();
      await ask();
      await quiet();
      await mic(p, "End voice conversation");
      await p.locator("#hands-free-toggle").tap();
      await type("Thank you.");
      await shows("Written answer.", ++written);
    });
  }
  await step(
    "a voice service that does not take a typed message: answered in writing",
    async () => {
      const { opts } = prov.state;
      prov.state.opts = { ...opts, deaf: true };
      await mic(p, "Start voice conversation");
      await ask();
      await quiet();
      await type("Hello?");
      const box = p.getByPlaceholder("Type a message");
      await box.fill("And one more th");
      await shows("Written answer.", ++written);
      if ((await box.inputValue()) !== "And one more th") throw new Error("the draft is gone");
      await box.fill("");
      prov.state.opts = opts;
    },
  );
  await p.waitForTimeout(2500);
  const mine = ((await (await fetch(`${sb}/__state`)).json()).T.ai_log ?? []).filter(
    (r) => r.intent === "live_voice" && r.user_id === user,
  );
  check(
    "after all that nothing is left open, no microphone, no call, and no message lay over the page",
    mine.every((r) => r.status === "ok") &&
      starts() - closes() <= base &&
      (await p.evaluate(() => window.probe.mics.every((t) => t.readyState === "ended"))) &&
      (await count("Are you there?")) <= 1 &&
      errors.length === 0,
    `${mine.filter((r) => r.status !== "ok").length} open, ${starts() - closes() - base} running, ${asked.filter((a) => a === "text answer").length} in writing ${errors.join(" ")}`,
  );
  await c.close();
}
{
  // Start and stop without waiting, as on the first evening; then a normal talk.
  const before = starts() - closes(); // a start the service has refused has nothing to close
  const { p, c } = await open({ handsFree: true });
  for (const ms of [50, 400, 900, 1500]) {
    await mic(p, "Start voice conversation");
    await p.waitForTimeout(ms);
    await mic(p, /^(Cancel|End voice conversation)$/);
    await p.waitForTimeout(300);
  }
  await mic(p, "Start voice conversation");
  await says(p, "Listening…");
  await p.evaluate(() => window.probe.ask());
  await p.waitForFunction(() => window.probe.loudAt !== null, null, { timeout: 15_000 });
  await mic(p, "End voice conversation");
  await p.waitForTimeout(2000);
  const all = (await (await fetch(`${sb}/__state`)).json()).T.ai_log ?? [];
  const mine = all.filter((r) => r.intent === "live_voice");
  check(
    "four talks broken off at once, then a normal one: every call is closed in the books",
    mine.length > 0 && mine.every((r) => r.status === "ok") && starts() - closes() === before,
    `${mine.filter((r) => r.status !== "ok").length} open, ${starts() - closes() - before} running`,
  );
  await c.close();
}
// Customers: nobody is a tester from here on.
await fetch(`${sb}/__tester?v=0`);
const access = (v) => fetch(`${sb}/__access?v=${encodeURIComponent(JSON.stringify(v))}`);
await access({ state: "premium" });
const heardWhole = async (p) => {
  await says(p, "Listening…");
  await p.evaluate(() => window.probe.ask());
  await p.waitForFunction(() => window.probe.loudAt !== null, null, { timeout: 15_000 });
  await p.waitForFunction(() => performance.now() - window.probe.quietAt > 1500, null, {
    timeout: 15_000,
  });
  return p.evaluate(() => Math.round(window.probe.quietAt - window.probe.loudAt));
};
/** The page of before, with its recorder and today's voice, must answer; nothing said is lost. */
const usualVoiceAnswers = async (p, asked, before) => {
  await p.locator("[data-companion-composer]").waitFor({ state: "detached", timeout: 15_000 });
  if (before) await says(p, before);
  const spoken = () => asked.filter((u) => u.includes("/api/stt")).length;
  const mics = await p.evaluate(() => window.probe.mics.length);
  await p
    .getByRole("button", { name: /talk|voice|mic|speak/i })
    .last()
    .tap();
  await p.waitForFunction((n) => window.probe.mics.length > n, mics, { timeout: 10_000 });
  await p.evaluate(() => window.probe.ask());
  await p.getByText("Written answer.").first().waitFor({ timeout: 25_000 });
  return spoken() > 0;
};
{
  const { p, c, errors, user } = await open({ handsFree: true });
  await mic(p, "Start voice conversation");
  const ms = await heardWhole(p);
  await mic(p, "End voice conversation");
  await p.waitForTimeout(2000);
  const mine = ((await (await fetch(`${sb}/__state`)).json()).T.ai_log ?? []).filter(
    (r) => r.user_id === user,
  );
  check(
    "a customer has the live voice, counted in minutes and not in the sum of the tests",
    ms > 2500 &&
      mine.some((r) => r.intent === "voice_call" && r.latency_ms > 0 && r.status === "ok") &&
      !mine.some((r) => r.intent === "live_voice") &&
      !errors.length,
    `${ms} ms ${errors.join(" ")}`,
  );
  await c.close();
}
for (const [name, state, text] of [
  ["24 hours over", { state: "none", reason: "ended" }, "Your free 24 hours are over."],
  [
    "24 hours not started",
    { state: "none", reason: "not_started" },
    "Start your free 24 hours to use this.",
  ],
]) {
  await access(state);
  const { p, c } = await open();
  const n = starts();
  await mic(p, "Start voice conversation");
  await p.getByText(text).first().waitFor({ timeout: 10_000 });
  check(
    `${name}: said before any microphone or call`,
    starts() === n && (await p.evaluate(() => window.probe.mics.length)) === 0,
  );
  await c.close();
}
await access({ state: "premium" });
{
  const { p, c, asked, user } = await open();
  await mic(p, "Start voice conversation");
  await heardWhole(p);
  // The rest of the month is used up while the page is open.
  await post("/rest/v1/ai_log", {
    user_id: user,
    intent: "voice_call",
    status: "ok",
    latency_ms: 30 * 60_000,
    error: JSON.stringify({ usd: 0.5 }),
  });
  await p
    .getByRole("button", { name: "Start voice conversation" })
    .waitFor({ timeout: 25_000 })
    .catch(() => undefined);
  await mic(p, /^(Start voice conversation|Talk again)$/);
  await p.getByText("Your live voice minutes are used up.").first().waitFor({ timeout: 15_000 });
  check(
    "minutes used up: the usual voice answers in the same conversation",
    await usualVoiceAnswers(p, asked, "When should I nap?"),
  );
  await c.close();
}
{
  prov.state.refuse = { direct: 503, gateway: 503 };
  const { p, c, asked } = await open();
  await mic(p, "Start voice conversation");
  await p.getByText(/Tap the mic and we go on with the usual voice/).waitFor({ timeout: 15_000 });
  check("the live voice is down: the usual voice answers", await usualVoiceAnswers(p, asked));
  prov.state.refuse = {};
  await c.close();
}
{
  // The service breaks off when a typed message is on its way and the next one is half written.
  const { opts } = prov.state;
  prov.state.opts = { ...opts, deaf: true };
  const { p, c, asked } = await open({ handsFree: true });
  await mic(p, "Start voice conversation");
  await heardWhole(p);
  const box = p.getByPlaceholder("Type a message");
  await box.fill("Hello?");
  await p.getByRole("button", { name: "Send", exact: true }).tap();
  await box.fill("And one more th");
  prov.drop();
  await p.locator("[data-companion-composer]").waitFor({ state: "detached", timeout: 15_000 });
  await p.getByText("Written answer.").first().waitFor({ timeout: 15_000 });
  check(
    "the service breaks off: the typed message is answered once, the half-written one is still there",
    (await p.getByText("Hello?", { exact: true }).count()) === 1 &&
      (await p
        .locator("textarea, input[type=text], input:not([type])")
        .evaluateAll((all) => all.some((x) => x.value === "And one more th"))) &&
      asked.filter((a) => a === "text answer").length === 1,
  );
  await c.close();
  // A message that was answered already is not sent once more when no later talk is possible.
  const again = await open({ handsFree: true });
  const page = again.p;
  await mic(page, "Start voice conversation");
  await heardWhole(page);
  const spoken = (asked, from) => asked.slice(from).some((u) => u.includes("/api/tts"));
  let from = again.asked.length; // the greeting was spoken before
  await page.getByPlaceholder("Type a message").fill("Hello?");
  await page.getByRole("button", { name: "Send", exact: true }).tap();
  await page.getByText("Written answer.").first().waitFor({ timeout: 15_000 });
  await page.waitForTimeout(6000);
  await mic(page, "Start voice conversation");
  await heardWhole(page);
  prov.drop();
  await page.locator("[data-companion-composer]").waitFor({ state: "detached", timeout: 15_000 });
  await page.waitForTimeout(3000);
  check(
    "a later talk breaks off: the message answered before, in writing and aloud, is not sent again",
    again.asked.filter((a) => a === "text answer").length === 1 && spoken(again.asked, from),
  );
  await again.c.close();
  // Headphones taken off while a typed message waits: answered, but only to be read.
  const off = await open({ handsFree: true, headphones: true });
  await mic(off.p, "Start voice conversation");
  await heardWhole(off.p);
  await off.p.getByPlaceholder("Type a message").fill("Hello?");
  await off.p.getByRole("button", { name: "Send", exact: true }).tap();
  from = off.asked.length;
  await off.p.evaluate(() => window.probe.unplug());
  await off.p.getByText("Written answer.").first().waitFor({ timeout: 15_000 });
  await off.p.waitForTimeout(2000);
  check(
    "headphones taken off while a typed message waits: answered in writing, not aloud",
    !spoken(off.asked, from),
  );
  prov.state.opts = opts;
  await off.c.close();
}
{
  const { p, c } = await open({ handsFree: true, headphones: true });
  await mic(p, "Start voice conversation");
  await says(p, "Listening…");
  await p.evaluate(() => window.probe.ask());
  await p.waitForFunction(() => window.probe.loudAt !== null, null, { timeout: 15_000 });
  await p.waitForTimeout(500);
  await p.evaluate(() => window.probe.unplug());
  await p.waitForTimeout(400);
  await p.evaluate(() => (window.probe.loudAt = null));
  await p.waitForTimeout(3000);
  const loud = await p.evaluate(() => window.probe.loudAt);
  await mic(p, /^(Start voice conversation|Talk again|End voice conversation)$/);
  await p.waitForTimeout(3000);
  check(
    "headphones taken off: silence at once, and the answer does not start again aloud",
    loud === null && (await p.evaluate(() => window.probe.loudAt)) === null,
  );
  await c.close();
}
const rows = (await (await fetch(`${sb}/__state`)).json()).T.ai_log ?? [];
const voice = rows.filter((r) => r.intent === "live_voice");
const money = [...voice, ...rows.filter((r) => r.intent === "voice_check_call")].reduce(
  (n, r) => n + JSON.parse(r.error).usd,
  0,
);
check("all money is in one sum below $1", money > 0 && money <= 1, `$${money.toFixed(3)}`);
const saved = rows.filter((r) => r.intent === "voice_check_result").map((r) => JSON.parse(r.error));
check(
  "times and lengths of the answers are saved",
  saved
    .flatMap((r) => r.turns)
    .filter((t) => t.complete && t.firstSoundMs > 500 && t.firstSoundMs < 2500).length >=
    +count * 2,
  JSON.stringify(saved[0]),
);
check(
  "charged in seconds, without tokens",
  voice.length > 0 && voice.every((r) => r.prompt_tokens + r.completion_tokens === 0),
  `${voice.length} rows`,
);
await prov.close();
await br.close();
console.log(failed ? `${failed} FAILED` : "ALL PASSED");
process.exit(failed ? 1 : 0);
