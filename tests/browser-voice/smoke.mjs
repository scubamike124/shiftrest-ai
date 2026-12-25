// First look: one tap turn against the stand-in services; prints what the page did.
import { join } from "node:path";
import { HERE, startServer, openPage, snapshot, waitFor, micButton, turnDurations, sleep } from "./lib.mjs";

const srv = await startServer({ pcm: process.env.PCM !== "0" });
const s = await openPage({ origin: srv.origin, wav: join(HERE, "out", process.env.WAV ?? "speech-loop.wav") });
const { page } = s;
try {
  console.log("mounted", JSON.stringify(await snapshot(page)));
  await micButton(page).tap();
  const t0 = Date.now();
  const listening = await waitFor(page, (x) => x.listening, { what: "listening", timeout: 8000 });
  console.log("listening after ms", Date.now() - t0, JSON.stringify(listening));
  await waitFor(page, (x) => !x.listening, { what: "capture end", timeout: 20000 });
  console.log("capture ended after ms", Date.now() - t0);
  await waitFor(page, (x) => x.speakingButton, { what: "speaking", timeout: 20000 });
  console.log("speaking after ms", Date.now() - t0);
  await waitFor(page, (x) => !x.speakingButton && !x.sendingStop, { what: "reply finished", timeout: 40000 });
  console.log("reply finished after ms", Date.now() - t0);
  await sleep(500);
  console.log("turns", JSON.stringify(await turnDurations(page), null, 1));
  console.log("final", JSON.stringify(await snapshot(page)));
} catch (e) {
  console.log("FAILED:", e.message);
} finally {
  console.log("server log", JSON.stringify(srv.state.log));
  console.log("events", JSON.stringify(await page.evaluate(() => window.__rp.events.map((e) => [Math.round(e.t), e.type, e.detail?.status ?? "", e.detail?.reason ?? ""]))).slice(0, 3000));
  console.log("console (last 25):\n" + s.consoleLines.slice(-25).join("\n"));
  await s.close();
  await srv.close();
}
