// How long it takes from the tap to a talk, with slow stand-ins; started by companion.e2e.mjs with START=1.
// Two different numbers, never mixed: from the tap to the talk, and from the end of the words to the answer.
// The stand-in database needs /__delay?ms= (how long every one of its answers takes).
const line = (v) => {
  const s = v.filter((x) => x !== null).sort((a, b) => a - b);
  return s.length
    ? `median ${s[s.length >> 1]}, worst ${s[s.length - 1]} ms (${s.length})`
    : "never";
};

export async function startScenes({ open, prov, sb, check, mic, says, starts, closes, count }) {
  const old = process.env.START === "old"; // the version before: measured only, nothing is expected of it
  const expect = (name, ok, more) =>
    old ? console.log("    ", name, more) : check(name, ok, more);
  const slow = async (db, call = 450, socket = 150) => {
    await fetch(`${sb}/__delay?ms=${db}`);
    Object.assign(prov.state, { callMs: call, socketMs: socket });
  };
  const fresh = () => fetch(`${sb}/rest/v1/ai_log`, { method: "DELETE" }); // the $1 starts anew
  const words = () =>
    Math.max(0, ...prov.log.filter((l) => l.what === "heard").map((l) => l.words));
  const watch = (p, micMs) =>
    p.evaluate((ms) => {
      const w = window.probe;
      w.micMs = ms;
      document.addEventListener(
        "click",
        (e) => {
          if (e.target.closest("[aria-label='Start voice conversation']")) {
            w.tapAt = performance.now();
            w.recordingAt = w.readyAt = w.loudAt = null;
            w.noMic = 0;
          }
        },
        true,
      );
      setInterval(() => {
        const dock = document.querySelector("[data-companion-composer]")?.parentElement;
        const text = dock?.textContent ?? "";
        const now = performance.now();
        if (/Listening/.test(text)) w.recordingAt ??= now;
        if (/Listening…/.test(text)) w.readyAt ??= now;
        if (w.tapAt && !dock?.querySelector("svg.lucide-mic")) w.noMic++;
      }, 10);
    }, micMs);
  /** After a talk that could not be connected the usual voice has taken over; opened again, the page is live. */
  const comeBack = async (p) => {
    if (await p.locator("[data-companion-composer]").count()) throw new Error("no usual voice");
    await p.reload();
    await p.getByRole("button", { name: "Start voice conversation" }).waitFor({ timeout: 60_000 });
    await watch(p, 250);
    await p.waitForTimeout(2500);
  };
  /** One talk of one question; `atOnce`: the words begin this long after the microphone is open. */
  const talk = async (p, atOnce = 0, wait = 60_000) => {
    prov.log.push({ what: "heard", words: 0 });
    const from = prov.log.length;
    await p.evaluate((ms) => {
      window.probe.atOnce = ms;
      window.probe.loudAt = null;
    }, atOnce);
    await mic(p, "Start voice conversation");
    await p.waitForFunction(() => window.probe.readyAt !== null, null, { timeout: wait });
    if (!atOnce) await p.evaluate(() => window.probe.ask());
    await p.waitForFunction(() => window.probe.loudAt !== null, null, { timeout: 20_000 });
    await p.waitForFunction(() => performance.now() - window.probe.quietAt > 1200, null, {
      timeout: 20_000,
    });
    const r = await p.evaluate(() => {
      const w = window.probe;
      return {
        recording: Math.round(w.recordingAt - w.tapAt),
        ready: Math.round(w.readyAt - w.tapAt),
        // From the end of the words, or from the talk where that came later (somebody who has waited).
        answer: Math.round(w.loudAt - w.askedAt),
        whole: w.quietAt - w.loudAt > 2400,
        noMic: w.noMic,
      };
    });
    r.words = Math.max(
      0,
      ...prov.log
        .slice(from)
        .filter((l) => l.what === "heard")
        .map((l) => l.words),
    );
    await mic(p, "End voice conversation");
    await p.getByRole("button", { name: "Start voice conversation" }).waitFor({ timeout: 10_000 });
    await p.waitForTimeout(400);
    return r;
  };
  const series = async (p, n, atOnce) => {
    const all = [];
    for (let i = 0; i < n; i++)
      try {
        all.push(await talk(p, atOnce));
      } catch (e) {
        console.log("  talk", i + 1, "failed:", String(e).slice(0, 160).replace(/\s+/g, " "));
        await p.screenshot({ path: `${process.env.SHOTS ?? "."}/fail-start.png` });
        await p
          .getByRole("button", { name: /^(Cancel|End voice conversation)$/ })
          .tap({ timeout: 1000 })
          .catch(() => undefined);
        await p.waitForTimeout(1500);
      }
    return all;
  };
  // Three times that are never mixed: what is said is kept from the first one on.
  const NAMES = {
    recording: "tap to recording",
    ready: "tap to connected",
    answer: "end of the question to the first sound",
    words: "ms of words heard by the voice service",
  };
  const show = (name, all) =>
    Object.entries(NAMES).forEach(([k, what]) =>
      console.log(`   ${name} | ${what}: ${line(all.map((r) => r[k]))}`),
    );
  const only = process.env.SCENE;
  const scene = async (name, work) => {
    if (only && !name.includes(only)) return;
    await fresh();
    await slow(30, 0, 0);
    try {
      await work();
    } catch (e) {
      expect(name, false, String(e).slice(0, 300));
    }
  };

  let whole = 0; // the whole question, when nothing of it is lost
  await scene("site", async () => {
    // 300 ms for every answer of the database reproduces the 5 s of 26 December; DB=100 is nearer to what was
    // measured on the live site for one answer.
    const db = +(process.env.DB ?? 300);
    const { p, c, errors } = await open({ handsFree: true });
    await slow(db);
    await watch(p, 250);
    await p.waitForTimeout(3000);
    const n = count || 20;
    const later = await series(p, n);
    whole = Math.min(...later.map((r) => r.words));
    show(`${n} talks one after the other, words after "Listening"`, later);
    expect(
      "every talk is connected and answered whole",
      later.length === n && later.every((r) => r.whole),
      `${later.length} of ${n}`,
    );
    expect(
      "the microphone is always there",
      later.every((r) => r.noMic === 0),
      String(later.map((r) => r.noMic)),
    );
    const ready = later.map((r) => r.ready).sort((a, b) => a - b);
    const middle = ready[ready.length >> 1];
    console.log(
      `TARGET tap to connected in 1500 ms: ${middle <= 1500 ? "MET" : "MISSED"}, ${line(ready)}, ${ready.filter((x) => x <= 1500).length} of ${ready.length} talks`,
    );
    // The bound of the test: with these stand-ins the start before took 4.8 s.
    expect(
      "regression limit, not the target: connected within 2.2 s, the worst one within 3",
      middle <= 2200 && Math.max(...ready) <= 3000,
      line(ready),
    );
    await fresh();
    const now = await series(p, Math.ceil(n / 2), 200);
    show("words from the open microphone on", now);
    expect(
      "no word is lost",
      now.length > 0 && now.every((r) => r.words >= whole - 160),
      `whole ${whole}, heard ${now.map((r) => r.words)}`,
    );
    expect("no error in the page", errors.length === 0, errors.join(" "));
    const saved = Object.values((await (await fetch(`${sb}/__state`)).json()).T.ai_log ?? [])
      .filter((r) => r.intent === "voice_check_result")
      .map((r) => JSON.parse(r.error));
    console.log("   stored row:", JSON.stringify(saved.at(-1)));
    await c.close();
  });
  for (const [db, call] of [
    [200, 200],
    [2000, 2000],
    [200, 5000],
  ])
    await scene(`delay ${db} ${call}`, async () => {
      const { p, c } = await open({ handsFree: true });
      await watch(p, 250);
      await p.waitForTimeout(1500);
      await slow(db, call, call / 4);
      const n = call > 1000 ? 2 : 4;
      const all = await series(p, n, 200);
      show(`database ${db} ms, voice service ${call} ms`, all);
      expect(
        `database ${db} ms, voice service ${call} ms: every talk is connected, no word is lost`,
        all.length === n && all.every((r) => r.words > 3300),
        String(all.map((r) => r.words)),
      );
      await c.close();
    });
  await scene("far too slow", async () => {
    // Five seconds for every single answer of the database: it cannot work, and that is said.
    const { p, c } = await open({ handsFree: true });
    await watch(p, 250);
    await p.waitForTimeout(1500);
    const running = starts() - closes();
    await slow(5000, 5000, 1000);
    await p.evaluate(() => (window.probe.atOnce = 200));
    await mic(p, "Start voice conversation");
    await p.getByText("This is taking longer. Keep talking").waitFor({ timeout: 6000 });
    if (process.env.SHOTS)
      await p.screenshot({ path: `${process.env.SHOTS}/companion-start-slow.png` });
    await p.getByText("I didn't hear you").waitFor({ timeout: 35_000 });
    expect(
      "a server that is far too slow: said plainly within half a minute, microphone closed",
      await p.evaluate(() => window.probe.mics.every((t) => t.readyState === "ended")),
      `${await p.evaluate(() => Math.round(performance.now() - window.probe.tapAt))} ms`,
    );
    await slow(100);
    await p.waitForTimeout(25_000);
    expect("nothing goes on in the background", starts() - closes() === running, "");
    await comeBack(p);
    expect("and the next talk works", (await series(p, 1, 200)).length === 1, "");
    await c.close();
  });
  await scene("no sound", async () => {
    const { p, c } = await open();
    await slow(100);
    await watch(p, 250);
    await p.waitForTimeout(1500);
    await p.evaluate(() => (window.probe.dead = true));
    await mic(p, "Start voice conversation");
    await p.getByText("The microphone is starting").waitFor({ timeout: 4000 });
    const early = await p.evaluate(() => window.probe.recordingAt);
    await p.getByText("I didn't hear anything").waitFor({ timeout: 14_000 });
    expect(
      "a microphone that gives only zeros: never red, opened once more, not called broken, closed after ten seconds",
      early === null &&
        (await p.evaluate(
          () =>
            window.probe.recordingAt === null &&
            window.probe.mics.length === 2 &&
            window.probe.mics.every((t) => t.readyState === "ended"),
        )),
      `${await p.evaluate(() => Math.round(performance.now() - window.probe.tapAt))} ms`,
    );
    await p.evaluate(() => (window.probe.dead = false));
    await p.locator("#hands-free-toggle").tap();
    expect("and the next talk works", (await series(p, 1, 200)).length === 1, "");
    await c.close();
  });
  await scene("short word first", async () => {
    // Tap to talk, while it connects: a short sound, a second of silence, then the question.
    const { p, c } = await open();
    await slow(500);
    await watch(p, 250);
    await p.waitForTimeout(1500);
    await mic(p, "Start voice conversation");
    await p.waitForFunction(() => window.probe.out);
    const from = prov.log.length;
    await p.evaluate(async () => {
      const w = window.probe;
      const o = w.ctx.createOscillator();
      const g = w.ctx.createGain();
      g.gain.value = 0.2;
      o.connect(g).connect(w.out);
      o.start(w.ctx.currentTime + 0.2);
      o.stop(w.ctx.currentTime + 0.8);
      await new Promise((r) => (o.onended = r));
      await new Promise((r) => setTimeout(r, 1000));
      await w.ask();
    });
    const answers = () =>
      p
        .locator('[role="log"]')
        .evaluate((l) => l.innerText.split("Try a short nap now").length - 1);
    for (let i = 0; i < 40 && (await answers()) < 2; i++) await p.waitForTimeout(500);
    await p.evaluate(() => (window.probe.loudAt = null));
    await p.waitForFunction(() => window.probe.loudAt !== null, null, { timeout: 10_000 });
    await p.waitForFunction(() => performance.now() - window.probe.quietAt > 1200, null, {
      timeout: 20_000,
    });
    const words = Math.max(
      0,
      ...prov.log
        .slice(from)
        .filter((l) => l.what === "heard")
        .map((l) => l.words),
    );
    expect(
      "a short word, a pause, then the question: both are heard, and both answers shown and spoken",
      words > 4000 && (await answers()) === 2,
      `${words} ms of words, ${await answers()} answers`,
    );
    await c.close();
  });
  await scene("ten rounds", async () => {
    const { p, c } = await open({ handsFree: true });
    await slow(300);
    await watch(p, 250);
    await mic(p, "Start voice conversation");
    const answers = [];
    for (let i = 0; i < 10; i++) {
      await says(p, "Listening…");
      await p.evaluate(() => window.probe.ask());
      await p.waitForFunction(() => window.probe.loudAt !== null, null, { timeout: 15_000 });
      answers.push(await p.evaluate(() => Math.round(window.probe.loudAt - window.probe.askedAt)));
      await p.waitForFunction(() => performance.now() - window.probe.quietAt > 1200, null, {
        timeout: 15_000,
      });
    }
    expect("ten questions in one talk, each answered", answers.length === 10, line(answers));
    await mic(p, "End voice conversation");
    await c.close();
  });
  const fails = [
    [
      "the voice service refuses once",
      () => (prov.state.refuse = { direct: 503 }),
      () => (prov.state.refuse = {}),
      900,
    ],
    ["the sound of the first connection never arrives", () => (prov.state.dead = 1), () => {}, 0],
  ];
  for (const [name, on, off, ms] of fails)
    await scene(`failure: ${name}`, async () => {
      const { p, c } = await open({ handsFree: true });
      await slow(100);
      await watch(p, 250);
      await p.waitForTimeout(1000);
      on();
      if (ms) setTimeout(off, ms);
      const [r] = await series(p, 1, 200);
      expect(
        `${name}: connected again by itself, with the same words`,
        !!r && r.words > 1500,
        JSON.stringify(r),
      );
      off();
      const next = await series(p, 2, 200);
      expect(`${name}: the next talks`, next.length === 2, line(next.map((x) => x.ready)));
      await c.close();
    });
  await scene("left and back", async () => {
    const { p, c } = await open({ handsFree: true });
    await slow(100);
    await watch(p, 250);
    const seen = (v) =>
      p.evaluate((v) => {
        Object.defineProperty(document, "visibilityState", { value: v, configurable: true });
        document.dispatchEvent(new Event("visibilitychange"));
      }, v);
    let good = 0;
    for (let i = 0; i < 3; i++) {
      await mic(p, "Start voice conversation");
      await p.waitForTimeout([200, 700, 2500][i]); // while connecting, and in the talk
      await seen("hidden");
      await p.waitForTimeout(800);
      const open = await p.evaluate(
        () => window.probe.mics.filter((t) => t.readyState === "live").length,
      );
      await seen("visible");
      await p.waitForTimeout(800);
      good += open === 0 && (await series(p, 1, 200)).length;
    }
    expect(
      "left in the middle and back: microphone closed, the next talk works",
      good === 3,
      `${good} of 3`,
    );
    // The network goes and comes back.
    await c.setOffline(true);
    await mic(p, "Start voice conversation");
    await p.waitForTimeout(1500);
    const said = /I couldn't connect[^\n]*/.exec(await p.locator("body").innerText())?.[0] ?? "";
    await c.setOffline(false);
    await comeBack(p);
    const after = await series(p, 2, 200);
    expect(
      "without a network it says so; with it the next talks work",
      after.length === 2 && /usual voice/.test(said),
      `"${said.slice(0, 110)}" ${line(after.map((r) => r.ready))}`,
    );
    await p.waitForTimeout(1500);
    const { ai_log = [] } = (await (await fetch(`${sb}/__state`)).json()).T;
    const calls = ai_log.filter((r) => r.intent === "live_voice" && r.model !== "none");
    const rows = ai_log
      .filter((r) => r.intent === "voice_check_result")
      .map((r) => JSON.parse(r.error).call);
    expect(
      "every call is closed and has its numbers",
      calls.every((r) => r.status === "ok" && rows.includes(r.id)),
      `${calls.length} calls, ${calls.filter((r) => !rows.includes(r.id)).length} without numbers`,
    );
    await c.close();
  });
  await scene("impatient", async () => {
    const { p, c } = await open({ handsFree: true });
    await slow(300);
    await watch(p, 250);
    const before = starts();
    const running = before - closes();
    await mic(p, "Start voice conversation");
    for (let i = 0; i < 4; i++) {
      await p.waitForTimeout(150);
      await p.locator("[data-companion-composer] button").first().tap();
    }
    await says(p, "Listening…");
    await p.waitForTimeout(500);
    expect(
      "four more taps while it connects: still one talk, and it goes on",
      starts() - before === 1 && (await p.getByText("Listening…").count()) > 0,
      `${starts() - before}`,
    );
    await p.waitForTimeout(800);
    await mic(p, "End voice conversation");
    await p.waitForTimeout(800);
    await mic(p, "Start voice conversation");
    await mic(p, "Cancel");
    await p.getByRole("button", { name: "Start voice conversation" }).waitFor({ timeout: 2000 });
    await p.waitForTimeout(3000);
    expect(
      "Cancel ends it at once, and nothing stays open",
      starts() - closes() === running &&
        (await p.evaluate(() => window.probe.mics.every((t) => t.readyState === "ended"))),
      `${starts() - closes() - running} running`,
    );
    await c.close();
  });
}
