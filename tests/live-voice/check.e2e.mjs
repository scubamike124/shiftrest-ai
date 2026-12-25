// The whole voice check against the stand-in services, in an iPhone-sized browser.
//   node tests/live-voice/check.e2e.mjs <site> <supabase stand-in> <scenario>
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE ?? "playwright");
import { startProvider } from "./provider.mjs";
const [site, sb, scenario = "pass"] = process.argv.slice(2);
const args = [
  "--no-sandbox",
  "--autoplay-policy=no-user-gesture-required",
  "--disable-features=WebRtcHideLocalIpsWithMdns",
];
const br = await chromium.launch({ args });
const prov = await startProvider(br, {
  port: 5400,
  answerMs: 2700, // the stand-in answer has 41 characters: normal speech
  thinkMs: scenario === "slow" ? 3600 : 700,
});
prov.state.textLateMs = Number(process.env.TEXT_LATE_MS ?? 500);
if (scenario === "refused") prov.state.refuse = { direct: 429, gateway: 403 };
if (scenario === "hiccup") {
  prov.state.refuse = { gateway: 503 }; // once
  const first = setInterval(() => {
    if (!prov.log.some((l) => l.what === "refused")) return;
    prov.state.refuse = {};
    clearInterval(first);
  }, 100);
}
if (scenario === "one-refused") prov.state.refuse = { gateway: 403 };
const post = (p, b) =>
  fetch(sb + p, { method: "POST", body: JSON.stringify(b) }).then((r) => r.json());
const email = `check${Date.now()}@example.test`;
await post("/auth/v1/signup", { email, password: "abcdefgh1" });
const session = await post("/auth/v1/verify", { email, token: "123456" });
await fetch(`${sb}/__tester?v=${scenario === "customer" ? 0 : 1}`);
const c = await br.newContext({
  viewport: { width: 393, height: 852 },
  isMobile: true,
  hasTouch: true,
  bypassCSP: true,
  serviceWorkers: "block",
});
await c.route("**/*", async (r) => {
  const q = r.request(),
    u = q.url();
  if (!u.startsWith(sb)) return /127\.0\.0\.1|^data:|^blob:/.test(u) ? r.continue() : r.abort();
  const h = { ...q.headers() };
  delete h.host;
  delete h["content-length"];
  const x = await fetch(u, { method: q.method(), headers: h, body: q.postData() || undefined });
  const hh = Object.fromEntries(x.headers);
  delete hh["content-length"];
  return r.fulfill({ status: x.status, headers: hh, body: Buffer.from(await x.arrayBuffer()) });
});
await c.addInitScript((s) => localStorage.setItem("sb-127-auth-token", JSON.stringify(s)), session);
const p = await c.newPage();
p.on("pageerror", (e) => console.log("pageerror", String(e).slice(0, 200)));
await p.goto(`${site}/lab/pilot-realtime`);
await p.waitForTimeout(6000);
const text = async () =>
  (
    await p
      .locator("main")
      .first()
      .innerText()
      .catch(() => p.locator("body").innerText())
  )
    .replace(/\s+/g, " ")
    .slice(0, 300);
console.log("opened:", await text());
if (scenario !== "customer") {
  await p.getByRole("button", { name: /start the check|continue/i }).tap();
  const t0 = Date.now();
  let last = "",
    left = false;
  while (Date.now() - t0 < 15 * 60_000) {
    await p.waitForTimeout(1000);
    const t = await p.locator("[role=status]").first().innerText();
    if (t !== last) console.log(Math.round((Date.now() - t0) / 1000) + "s", (last = t));
    if (scenario === "left" && !left && /conversation 2/.test(t)) {
      left = true;
      await p.waitForTimeout(3000);
      await p.evaluate(() => {
        Object.defineProperty(document, "visibilityState", { value: "hidden", configurable: true });
        document.dispatchEvent(new Event("visibilitychange"));
      });
      await p.waitForTimeout(2500);
      console.log(
        "after leaving:",
        await text(),
        "calls open:",
        prov.log.filter((l) => l.what === "start").length -
          prov.log.filter((l) => /hangup|session.close/.test(l.what)).length,
      );
      break;
    }
    if (/^(Finished|Stopped)/.test(t)) break;
    if (scenario === "hiccup" && /conversation 5/.test(t)) break;
  }
  console.log("shown:", await text());
  if (process.env.SHOTS) await p.screenshot({ path: `${process.env.SHOTS}/check-${scenario}.png` });
  const rows = ((await (await fetch(sb + "/__state")).json()).T.ai_log ?? []).filter(
    (r) => r.user_id === session.user.id,
  );
  const res = rows.filter((r) => r.intent === "voice_check_result").map((r) => JSON.parse(r.error));
  const calls = rows.filter((r) => r.intent === "voice_check_call");
  for (const r of res) console.log(JSON.stringify(r));
  console.log(
    "calls",
    calls.length,
    "sum usd",
    calls.reduce((n, r) => n + JSON.parse(r.error).usd, 0).toFixed(4),
    "tokens",
    rows.reduce((n, r) => n + r.prompt_tokens + r.completion_tokens, 0),
  );
  console.log("sample", calls[0]?.error, calls.at(-1)?.error);
  console.log("tables touched", Object.keys((await (await fetch(sb + "/__state")).json()).T));
}
await prov.close();
await br.close();
