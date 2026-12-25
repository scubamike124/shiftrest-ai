import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const here = fileURLToPath(new URL(".", import.meta.url));
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE ?? "playwright");
const pictures = process.argv[2];
if (pictures) mkdirSync(pictures, { recursive: true });
const assets = join(here, "../../.output/public/assets");
const css = existsSync(assets) ? readdirSync(assets).filter((f) => f.endsWith(".css")).map((f) => readFileSync(join(assets, f), "utf8")).join("\n") : "";
const html = `<!doctype html><html lang="en" class="dark"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><style>${css}</style><body><div id="root"></div><script type="module" src="/bundle.js"></script>`;
const A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const NONE = { state: "none", reason: "ended" };

const browser = await chromium.launch(process.env.CHROMIUM ? { executablePath: process.env.CHROMIUM } : {});
/** A phone: `world` is the server and the sign-in, `store` what Apple's side answers. */
async function phone(path, { world = {}, store = {}, plugin = true } = {}) {
  const context = await browser.newContext({ viewport: { width: 393, height: 852 }, deviceScaleFactor: 2, locale: "en-US", userAgent: "Mozilla/5.0 (iPhone) RestPilotApp/1.0" });
  const page = await context.newPage();
  page.setDefaultTimeout(12_000);
  page.errors = [];
  page.on("pageerror", (e) => page.errors.push(String(e)));
  await page.route("**/*", (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === "/bundle.js") return route.fulfill({ contentType: "text/javascript", body: readFileSync(join(here, "out/bundle.js"), "utf8") });
    return url.hostname === "app.test" && route.request().resourceType() === "document" ? route.fulfill({ contentType: "text/html", body: html }) : route.abort();
  });
  await page.addInitScript(([w, s, installed]) => {
    window.world = { user: null, access: null, owner: null, stripe: false, iapReady: true, serverDown: false, calls: [], places: [], ...w };
    const products = [{ id: "restpilot_monthly", name: "Monthly", price: "$7.99", period: "month" }, { id: "restpilot_annual", name: "Annual", price: "$49.99", period: "year" }];
    window.store = { canPay: true, products, held: [], buy: "bought", native: [], ...s };
    const proofs = () => ({ held: window.store.held, past: [], renewals: [] });
    const listeners = [];
    window.changed = () => listeners.forEach((cb) => cb(proofs()));
    window.Capacitor = {
      isNativePlatform: () => true, getPlatform: () => "ios", PluginHeaders: installed ? [{ name: "RestPilotStore" }] : [],
      addListener: (_p, _e, cb) => (listeners.push(cb), { remove() {} }),
      async nativePromise(_p, method, args) {
        window.store.native.push([method, args]);
        const fail = window.store.fail?.[method];
        if (fail) throw Object.assign(new Error(fail), { code: fail });
        if (method === "buy") {
          if (window.store.buy !== "bought") return { outcome: window.store.buy };
          window.store.held = ["new.signed.text"];
          return { outcome: "bought", jws: "new.signed.text", ...proofs() };
        }
        if (method === "restore") window.store.held = window.store.restores ?? window.store.held;
        return { canPay: window.store.canPay, products: window.store.products, ...proofs() };
      },
    };
  }, [{ user: A, access: NONE, ...world }, store, plugin]);
  await page.goto(`https://app.test${path}`);
  return page;
}
const sees = (page, text) => page.getByText(text).first().waitFor({ timeout: 12_000 });
const button = (page, name) => page.getByRole("button", { name });
const picture = (page, name) => (pictures ? page.screenshot({ path: join(pictures, `${name}.png`) }) : null);
const bought = (page) => page.evaluate(() => window.store.native.filter(([m]) => m === "buy"));
const noPlans = async (page) => assert.equal(await button(page, /Monthly|Annual/).count(), 0, "no plan is offered");

const cases = {
  async "the note starts the 24 hours, a quiet line shows until when, and the feature is open"() {
    const page = await phone("/dashboard", { world: { access: { state: "none", reason: "not_started" } } });
    await sees(page, "24 hours of full access, free");
    await sees(page, /No payment details, nothing to cancel, and nothing renews/);
    assert.equal(await page.evaluate(() => window.world.calls.includes("start")), false, "looking starts nothing");
    await picture(page, "note");
    await button(page, "Start my 24 hours").click();
    await page.getByTestId("free-access-line").waitFor();
    assert.match(await page.getByTestId("free-access-line").innerText(), /^Full access, free until \w+day at \d+:\d\d [AP]M\.$/);
    assert.equal(await page.getByTestId("free-access-note").count(), 0);
    await page.getByRole("link", { name: "Companion" }).click();
    await button(page, "Ask the coach").click();
    await sees(page, "Here is your plan for tonight.");
    return page;
  },
  async "the note without a connection says that nothing has started; put away, it stays away"() {
    const page = await phone("/dashboard", { world: { access: { state: "none", reason: "not_started" }, serverDown: true } });
    await button(page, "Start my 24 hours").click();
    await sees(page, /your 24 hours have not started/);
    await button(page, "Not now").click();
    assert.equal(await page.getByTestId("free-access-note").count(), 0);
    return page;
  },
  async "a closed feature offers the 24 hours to someone who has not had them, over the page they are on"() {
    const page = await phone("/companion", { world: { access: { state: "none", reason: "not_started" } } });
    await button(page, "Ask the coach").click();
    await button(page, "Start").click();
    await button(page, "Start my 24 hours").click();
    await page.getByRole("dialog").waitFor({ state: "detached" });
    await button(page, "Ask the coach").click();
    await sees(page, "Here is your plan for tonight.");
    return page;
  },
  async "over: one tap from the closed feature to the plans; bought; back with the feature open and nothing lost, same page, same sign-in"() {
    const page = await phone("/companion");
    await page.waitForFunction(() => window.world.calls.includes("allowance"));
    await page.evaluate(() => ((window.neverReloaded = true), (window.world.calls.length = 0)));
    await button(page, "Ask the coach").click();
    await sees(page, "Your free 24 hours are over.");
    await picture(page, "over");
    await button(page, "See plans").click();
    await button(page, /Monthly · \$7\.99 \/ month/).waitFor();
    await button(page, /Annual · \$49\.99 \/ year/).waitFor();
    await button(page, /Monthly/).click();
    await sees(page, "Companion");
    await page.waitForURL("**/companion");
    await sees(page, "Saved yesterday: slept 6 h 40 m");
    await button(page, "Ask the coach").click();
    await sees(page, "Here is your plan for tonight.");
    assert.deepEqual(await bought(page), [["buy", { product: "restpilot_monthly", account: A }]]);
    assert.equal(await page.evaluate(() => window.neverReloaded), true);
    assert.equal(await page.evaluate(() => window.world.calls.includes("allowance")), true, "an old 'used up' is read again");
    return page;
  },
  async "the plan screen has everything Apple asks for"() {
    const page = await phone("/paywall");
    await button(page, /Annual/).waitFor();
    for (const text of [/renews automatically/, /Payment is charged to your Apple Account/, /stay free, and everything you saved stays/]) await sees(page, text);
    for (const name of ["Terms of Use", "Privacy Policy"]) assert.equal(await page.getByRole("link", { name }).count(), 1);
    for (const name of ["Restore purchases", "Manage subscription"]) assert.equal(await button(page, name).count(), 1);
    assert.doesNotMatch(await page.locator("body").innerText(), /trial|unlimited|website|stripe/i);
    if (pictures) await page.screenshot({ path: join(pictures, "plans.png"), fullPage: true });
    await button(page, "Manage subscription").click();
    assert.equal(await page.evaluate(() => window.store.native.at(-1)[0]), "manage");
    return page;
  },
  async "bought, but our server cannot be reached: nothing is sold again, and it opens when the server is back"() {
    const page = await phone("/paywall?from=%2Fcompanion", { world: { serverDown: true } });
    await button(page, /Monthly/).click();
    await sees(page, "Apple has your purchase");
    await noPlans(page);
    await picture(page, "unconfirmed");
    await page.evaluate(() => (window.world.serverDown = false));
    await button(page, "Check again").click();
    await page.waitForURL("**/companion");
    assert.equal((await bought(page)).length, 1);
    return page;
  },
  async "the app was closed during the purchase: the next opening finds it, on any page"() {
    const page = await phone("/companion", { store: { held: ["signed.last.time"] } });
    await page.waitForFunction(() => window.world.access.state === "premium");
    await button(page, "Ask the coach").click();
    await sees(page, "Here is your plan for tonight.");
    return page;
  },
  async "a purchase approved later arrives by itself"() {
    const page = await phone("/paywall", { store: { buy: "pending" } });
    await button(page, /Annual/).click();
    await sees(page, /waiting for approval/);
    await page.evaluate(() => ((window.store.held = ["approved.by.parent"]), window.changed()));
    await page.waitForFunction(() => window.world.access.state === "premium");
    return page;
  },
  async "restore on a new phone opens Premium; with nothing to restore it says so"() {
    const page = await phone("/paywall", { world: { owner: A }, store: { restores: ["old.signed.text"] } });
    await sees(page, "RestPilot Premium · Monthly");
    const empty = await phone("/paywall");
    await button(empty, "Restore purchases").click();
    await sees(empty, "No active App Store subscription was found for this Apple Account.");
    const fresh = await phone("/paywall", { store: { restores: ["old.signed.text"] } });
    await button(fresh, "Restore purchases").click();
    await sees(fresh, "Purchases restored. RestPilot Premium is active.");
    return fresh;
  },
  async "restore on another account changes nothing, names the reason and sells nothing"() {
    const page = await phone("/paywall", { world: { user: B, owner: A }, store: { held: ["signed.for.a"] } });
    await sees(page, "This Apple Account already pays for RestPilot Premium");
    await noPlans(page);
    await picture(page, "other-account");
    await button(page, "Restore purchases").click();
    await page.waitForTimeout(300);
    assert.equal(await page.evaluate(() => window.world.owner), A);
    return page;
  },
  async "a website subscriber keeps Premium in the app and is not sold a second one"() {
    const page = await phone("/paywall", { world: { stripe: true, access: { state: "premium" } } });
    await sees(page, "Billed through the RestPilot website");
    await noPlans(page);
    return page;
  },
  async "subscribed elsewhere while the plans were open: asked again before Apple's sheet"() {
    const page = await phone("/paywall");
    await button(page, /Monthly/).waitFor();
    await page.evaluate(() => (window.world.stripe = true));
    await button(page, /Monthly/).click();
    await sees(page, "You already have RestPilot Premium.");
    assert.deepEqual(await bought(page), []);
    return page;
  },
  async "cancelled, offline, not allowed, no plans"() {
    const cancelled = await phone("/paywall", { store: { buy: "cancelled" } });
    await button(cancelled, /Monthly/).click();
    await cancelled.waitForTimeout(300);
    assert.equal(await cancelled.getByRole("status").count(), 0, "changing one's mind is not an error");
    const offline = await phone("/paywall", { store: { fail: { buy: "OFFLINE" } } });
    await button(offline, /Monthly/).click();
    await sees(offline, /App Store can't be reached/);
    const blocked = await phone("/paywall", { store: { canPay: false } });
    await sees(blocked, /switched off on this iPhone/);
    assert.equal(await button(blocked, /Monthly/).isDisabled(), true);
    const none = await phone("/paywall", { store: { products: [] } });
    await sees(none, /plans can.t be loaded right now/);
    return none;
  },
  async "another account signs in while the plans are open: the old account's plan is not shown to it"() {
    const page = await phone("/paywall", { world: { owner: A }, store: { held: ["signed.for.a"] } });
    await sees(page, "RestPilot Premium · Monthly");
    await page.evaluate((b) => window.signInAs(b), B);
    await sees(page, "This Apple Account already pays for RestPilot Premium");
    assert.equal(await page.getByText("RestPilot Premium · Monthly").count(), 0);
    return page;
  },
  async "before the database change, and in builds without the plugin, nothing can be bought"() {
    const early = await phone("/paywall", { world: { iapReady: false } });
    await sees(early, "Subscriptions aren't available in the app yet.");
    const old = await phone("/companion", { plugin: false });
    await button(old, "Ask the coach").click();
    await sees(old, "Your free 24 hours are over.");
    assert.equal(await button(old, "See plans").count(), 0);
    return old;
  },
  async "places saved earlier can be seen and deleted while travel times are not offered; nobody else sees the card"() {
    const page = await phone("/skills", { world: { places: [{ id: "1", kind: "home", label: "Home", address: "1 Example St" }, { id: "2", kind: "work", label: "Work", address: "2 Example St" }] } });
    page.on("dialog", (d) => d.accept());
    await sees(page, /Travel times are not available now/);
    assert.equal(await button(page, /^Add/).count(), 0);
    await button(page, "Remove Home").click();
    await page.getByText("1 Example St").waitFor({ state: "detached" });
    await button(page, "Remove Work").click();
    await page.getByText("Saved places").waitFor({ state: "detached" });
    const empty = await phone("/skills");
    await sees(empty, "Skills");
    await empty.waitForTimeout(300);
    assert.equal(await empty.getByText("Saved places").count(), 0);
    const down = await phone("/skills", { world: { serverDown: true } });
    await sees(down, /saved places couldn.t be loaded/);
    return page;
  },
};

let failed = 0;
const wanted = Object.entries(cases).filter(([name]) => !process.env.ONLY || name.includes(process.env.ONLY));
for (const [name, run] of wanted) {
  try {
    const page = await run();
    assert.deepEqual(page.errors, []);
    console.log(`ok      ${name}`);
  } catch (e) {
    failed++;
    console.log(`FAILED  ${name}\n        ${String(e.message ?? e).split("\n").slice(0, 6).join("\n        ")}`);
    for (const p of browser.contexts().flatMap((c) => c.pages())) console.log("        page:", (await p.locator("body").innerText()).slice(0, 400).replaceAll("\n", " | "), p.errors);
  }
  for (const c of browser.contexts()) await c.close();
}
await browser.close();
console.log(`${wanted.length - failed} of ${wanted.length} passed`);
process.exit(failed ? 1 : 0);
