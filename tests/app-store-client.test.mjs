// The website's side of Apple's store in the app: the bridge to the plugin, telling the server, and the words.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { loadTs } from "./_load-ts.mjs";
import { APP_UA, loadNativeApp, SAFARI_UA } from "./_native-harness.mjs";

const read = (p) => readFileSync(new URL("../" + p, import.meta.url), "utf8");
const L = "src/lib/entitlements/";
const products = loadTs(`${L}app-store-products.ts`);
const { confirmPurchases, CONFIRM_PAUSES_MS } = loadTs(`${L}store-confirmation.ts`);
const { createStoreSync, RESEND_AFTER_MS } = loadTs(`${L}store-resync.ts`, { modules: { "./app-store-products": products } });
const copy = loadTs(`${L}access-copy.ts`);
const USER = "11111111-1111-4111-8111-111111111111";
const bag = (held = [], past = []) => ({ held, past, renewals: [] });

function bridge({ platform = "ios", plugin = "RestPilotStore", ua = APP_UA, native = true, answers = {} } = {}) {
  const calls = [];
  const listeners = {};
  const Capacitor = {
    isNativePlatform: () => native, getPlatform: () => platform, PluginHeaders: [{ name: plugin }],
    async nativePromise(p, method, args) {
      calls.push([p, method, args]);
      const a = answers[method];
      if (a instanceof Error) throw a;
      return a;
    },
    addListener: (p, event, cb) => ((listeners[event] = cb), { remove: () => delete listeners[event] }),
  };
  const window = native ? { Capacitor } : {};
  const mod = loadTs(`${L}iap-bridge.ts`, { modules: { "@/lib/native-app": loadNativeApp(window, { userAgent: ua }), "./app-store-products": products }, globals: { window } });
  return { mod, calls, listeners };
}
const failure = (code) => Object.assign(new Error("x"), { code });

test("bridge: silent on the website, on Android and in builds without the plugin", async () => {
  for (const o of [{ native: false, ua: SAFARI_UA }, { platform: "android" }, { plugin: "Purchases" }]) {
    const { mod, calls } = bridge(o);
    assert.equal(mod.iapAvailable(), false);
    await assert.rejects(mod.readStore(), (e) => mod.storeErrorCode(e) === "UNAVAILABLE");
    mod.onStoreChanged(assert.fail)();
    assert.deepEqual(calls, []);
  }
});

test("bridge: Apple's own price text, known plans only, and only signed texts", async () => {
  const { mod } = bridge({ answers: { state: { canPay: true, held: ["a.b.c", { x: 1 }], products: [
    { id: "restpilot_annual", name: "Annual", price: "54,99 €", period: "year" }, { id: "restpilot_monthly", price: "8,99 €", trial: "14 days" }, { id: "other", price: "1" }, { id: "restpilot_monthly" }] } } });
  const s = await mod.readStore();
  assert.deepEqual(s.products, [{ id: "restpilot_annual", plan: "annual", price: "54,99 €" }, { id: "restpilot_monthly", plan: "monthly", price: "8,99 €" }]);
  assert.deepEqual(s.purchases, bag(["a.b.c"]));
});

test("bridge: buying names the account; cancelled and waiting are not errors, anything unclear is", async () => {
  const bought = bridge({ answers: { buy: { outcome: "bought", jws: "n.e.w", held: ["o.l.d"], past: [], renewals: [] } } });
  assert.deepEqual(await bought.mod.buy("restpilot_monthly", USER), { outcome: "bought", purchases: bag(["n.e.w", "o.l.d"]) });
  assert.deepEqual(bought.calls, [["RestPilotStore", "buy", { product: "restpilot_monthly", account: USER }]]);
  for (const [answer, outcome] of [[{ outcome: "pending" }, "pending"], [{ outcome: "cancelled" }, "cancelled"], [failure("CANCELLED"), "cancelled"]])
    assert.deepEqual(await bridge({ answers: { buy: answer } }).mod.buy("restpilot_monthly", USER), { outcome });
  for (const answer of [{ outcome: "bought" }, {}, undefined, failure("OFFLINE")]) await assert.rejects(bridge({ answers: { buy: answer } }).mod.buy("restpilot_monthly", USER));
});

test("bridge: a change Apple announces is passed on until it is no longer wanted", async () => {
  const { mod, listeners } = bridge();
  const seen = [];
  const stop = mod.onStoreChanged((p) => seen.push(p));
  listeners.changed({ held: ["a.b.c"] });
  const late = listeners.changed;
  await null;
  stop();
  late({ held: ["d.e.f"] });
  assert.deepEqual(seen, [bag(["a.b.c"])]);
});

const same = async () => true;
const active = { entitlement: { hasApple: true, active: true }, held: "mine" };
test("telling the server: only the question is repeated, after pauses; then the purchase waits, it is never sold again", async () => {
  const waits = [];
  const run = (answers, signedIn = same) => {
    waits.length = 0;
    let n = 0;
    return confirmPurchases(async () => { const a = answers[Math.min(n++, answers.length - 1)]; if (a instanceof Error) throw a; return a; }, signedIn, async (ms) => waits.push(ms));
  };
  assert.equal((await run([active])).result, "active");
  assert.equal((await run([new Error("offline"), { error: "busy" }, active])).result, "active");
  assert.deepEqual(waits, CONFIRM_PAUSES_MS);
  assert.deepEqual(await run([new Error("offline")]), { result: "unreachable" });
  assert.equal((await run([{ entitlement: { hasApple: false, active: false }, held: "other" }])).result, "other");
  assert.equal((await run([{ entitlement: { hasApple: false, active: true }, held: "none" }])).result, "nothing", "a website plan is not an Apple purchase");
  assert.equal(await run([active], async () => false), null, "another account signed in meanwhile");
});

test("keeping in step: opening and coming to the front ask once; failures are asked again; new purchases go at once", async () => {
  let now = 0;
  let held = bag(["a.b.c"]);
  let answer = { error: "offline" };
  const sent = [];
  const sync = createStoreSync({ available: () => true, read: async () => held, now: () => now, sync: async (p) => (sent.push(p), answer) });
  assert.equal(await sync(), "failed");
  answer = active;
  assert.deepEqual(await Promise.all([sync(), sync()]), ["synced", "known"]);
  assert.equal(await sync(bag(["n.e.w"])), "synced");
  held = bag(["n.e.w"]);
  assert.equal(await sync(), "known");
  now += RESEND_AFTER_MS;
  assert.equal(await sync(), "synced");
  held = bag();
  assert.equal(await sync(), "nothing");
  assert.equal(sent.length, 4);
  assert.equal(await createStoreSync({ available: () => false, read: assert.fail, sync: assert.fail, now: () => 0 })(), "unavailable");
  assert.equal(await createStoreSync({ available: () => true, read: async () => { throw new Error("x"); }, sync: assert.fail, now: () => 0 })(), "failed");
});

test("the way back after buying is a page of this app and nothing else", () => {
  const { planReturn } = loadTs(`${L}plan-navigation.ts`);
  for (const ok of ["/companion", "/companion?intro=1", "/dashboard"]) assert.equal(planReturn(ok), ok);
  for (const bad of ["//evil.test", "/\\evil.test", "https://evil.test", "/", "/paywall", "/paywall?from=/x", "/auth", "/api/ai", "javascript:1", 5, null, "/a" + "b".repeat(400)]) assert.equal(planReturn(bad), undefined, String(bad));
});

test("the words: until when, no 'trial', no 'unlimited', nothing about buying where nothing is sold", () => {
  assert.equal(copy.freeAccessLine("2026-12-26T20:40:00Z", { locale: "en-US", timeZone: "UTC" }), "Full access, free until Saturday at 8:40 PM.");
  const all = JSON.stringify([copy.FREE_ACCESS_NOTE, copy.PLAN_TABLE, copy.FREE_START, copy.OPEN_FREE_ACCESS_MESSAGES, ...["not_started", "ended", "used_before"].flatMap((r) => [copy.noAccessCopy(r, true), copy.noAccessCopy(r, false)])]);
  assert.doesNotMatch(all, /trial|unlimited|\d+ (minutes|messages)/i);
  for (const r of ["not_started", "ended", "used_before"]) assert.doesNotMatch(JSON.stringify([copy.noAccessCopy(r, false), copy.accessEndedBody({ reason: r })]), /premium\b(?!_)|subscri|plan[s ]*\b(?!ner)|buy|price/i, r);
  assert.match(copy.ALWAYS_FREE, /everything you saved stays/);
  assert.equal(copy.PLAN_TABLE.find((r) => r.label === "Crisis help").free, true);
});

test("the plan screen: Apple's price, renewal, terms, privacy, restore, manage; no Stripe, no website, no price of ours", () => {
  const src = read("src/components/subscription/NativeSubscription.tsx");
  for (const s of ["Restore purchases", "Manage subscription", "renews automatically", 'to="/legal/terms"', 'to="/legal/subscription"', 'to="/legal/privacy"', "{product.price} / {CADENCE[plan]}"]) assert.ok(src.includes(s), s);
  assert.doesNotMatch(src, /createCheckoutSession|createPortalSession|@\/lib\/stripe|restpilotai\.com|\/pricing|\$\d|\btrial\b.*(day|free)|revenuecat/i);
  assert.match(src, /usExternalLinkEnabled: false/);
  assert.match(src, /if \(status && "entitlement" in status && !status\.iapReady\) return <NativeSubscriptionNotice \/>;/);
  const buy = src.indexOf("async function onBuy");
  for (const check of ["await getEntitlementStatus()", "latest.entitlement.active", "latest.entitlement.stripeBillingIssue", "!latest.iapReady"]) assert.ok(src.indexOf(check, buy) < src.indexOf("await buy(", buy), check);
  assert.match(read("src/components/subscription/AppSubscriptionScreen.tsx"), /if \(!iapAvailable\(\)\) return null;/);
});

test("the access answer: strict, and the daily allowance of before goes on until docs/storekit is applied", async () => {
  const access = loadTs(`${L}app-access.server.ts`, { modules: { "./store-errors": loadTs(`${L}store-errors.ts`) } });
  assert.deepEqual(access.parseAppAccess({ state: "free", started_at: "s", ends_at: "e" }), { state: "free", startedAt: "s", endsAt: "e" });
  for (const bad of [null, {}, { state: "free" }, { state: "none", reason: "paused" }, { state: "gold" }]) assert.throws(() => access.parseAppAccess(bad));
  const old = (answers) => ({ rpc: async (name, a) => name === "app_access" ? { data: null, error: { code: "PGRST202" } } : (answers[a.check_env ?? a._role] ?? { data: false, error: null }) });
  assert.deepEqual(await access.getAppAccess(old({ live: { data: true, error: null } }), USER), { state: "premium" });
  assert.equal((await access.getAppAccess(old({}), USER)).state, "free");
  await assert.rejects(access.getAppAccess(old({ live: { data: null, error: { code: "57014" } } }), USER));
  await assert.rejects(access.getAppAccess({ rpc: async () => ({ data: null, error: { code: "57014" } }) }, USER), "not known is an error, never access");
});

test("80% and 100% of a day's free starts reach the owner; a failing message never reaches the customer", async () => {
  const alerts = [];
  let data;
  let broken = false;
  const access = loadTs(`${L}app-access.server.ts`, { modules: { "./store-errors": loadTs(`${L}store-errors.ts`) } });
  const { startMyFreeAccess } = loadTs(`${L}app-access.functions.ts`, {
    modules: {
      "@tanstack/react-start": { createServerFn: () => ({ middleware() { return this; }, handler: (fn) => fn }) },
      "@tanstack/react-start/server": { getRequest: () => new Request("https://x.test/", { headers: { "cf-connecting-ip": "203.0.113.7" } }) },
      "@/integrations/supabase/auth-middleware": { requireSupabaseAuth: {} },
      "@/integrations/supabase/client.server": { supabaseAdmin: { rpc: async () => ({ data, error: null }) } },
      "@/lib/ops/alert.server": { notifyOwner: async (a) => { if (broken) throw new Error("mail"); alerts.push(a); } },
      "./access-copy": copy, "./store-errors": loadTs(`${L}store-errors.ts`), "./app-access.server": access,
    },
    globals: { console: { warn() {}, error() {} } },
  });
  const start = (answer) => ((data = answer), startMyFreeAccess({ context: { userId: USER } }));
  const free = { state: "free", started_at: "s", ends_at: "e" };
  assert.equal((await start({ ...free, alert: 80 })).access.state, "free");
  assert.deepEqual(await start({ state: "none", reason: "paused", alert: 100 }), { error: copy.OPEN_FREE_ACCESS_MESSAGES.paused });
  await start({ ...free, alert: null });
  assert.deepEqual(alerts.map((a) => a.message.slice(0, 3)), ["80%", "All"]);
  assert.doesNotMatch(JSON.stringify(alerts), /203\.0|1111/, "no address and no account in it");
  broken = true;
  assert.equal((await start({ ...free, alert: 100 })).access.state, "free");
});
