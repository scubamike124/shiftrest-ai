// Apple's signed texts, through the real verifier, the real server functions and the real SQL (PostgreSQL).
// The signing keys are made for the run; the server would refuse them, because it trusts Apple's own root only.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { readFileSync } from "node:fs";
import { loadTs } from "./_load-ts.mjs";
import { quoteLiteral as q, startMigratedDatabase } from "./_pg-supabase.mjs";

const { DAY, makeChain, SIGNED_AT, signJws, transaction } = loadTs("tests/_apple-chain.ts");
const L = "src/lib/entitlements/";
const jws = loadTs(`${L}apple-jws.ts`);
const products = loadTs(`${L}app-store-products.ts`);
const errors = loadTs(`${L}store-errors.ts`);
const storeSwitch = loadTs(`${L}store-switch.ts`);
const merge = loadTs(`${L}merge.ts`, { modules: { "./store-switch": storeSwitch } });
const warnings = [];
const quiet = { warn: (m) => warnings.push(m), error: (...m) => warnings.push(m.join(" ")) };
const server = loadTs(`${L}apple-store.server.ts`, {
  modules: { "./apple-jws": jws, "./app-store-products": products, "./merge": merge, "./store-errors": errors },
  globals: { console: quiet },
});
const chain = await makeChain();
const options = { roots: [chain.root] };
const sign = (over = {}) => signJws(chain, transaction(over));
const renewal = (over = {}) =>
  signJws(chain, { originalTransactionId: "2000000000000001", environment: "Production", autoRenewStatus: 1, signedDate: SIGNED_AT, ...over });
const bag = (held = [], past = [], renewals = []) => ({ held, past, renewals });

const A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

describe("what is refused before anything is stored", () => {
  const calls = [];
  const admin = { rpc: async (...a) => (calls.push(a), { data: "mine", error: null }) };
  const report = (held, env = {}) => server.recordPurchases(admin, A, bag(held), env, options);
  test("a text Apple did not sign: another chain, a changed payload, no signature, another algorithm", async () => {
    const stranger = await makeChain();
    const good = await sign();
    const [h, , s] = good.split(".");
    const forged = `${h}.${Buffer.from(JSON.stringify(transaction({ expiresDate: SIGNED_AT + 9999 * DAY }))).toString("base64url")}.${s}`;
    for (const bad of [await signJws(stranger, transaction()), forged, `${h}.${good.split(".")[1]}.AAAA`, await signJws(chain, transaction(), { algorithm: "none" })])
      assert.equal(await report([bad]), "none");
    assert.equal(await server.recordPurchases(admin, A, bag([good]), {}), "none", "the real server trusts Apple's root only");
    assert.deepEqual(calls, []);
  });
  test("another app, another product, family sharing, a replaced plan, no end date", async () => {
    for (const over of [{ bundleId: "com.evil" }, { productId: "restpilot_lifetime" }, { type: "Consumable" }, { inAppOwnershipType: "FAMILY_SHARED" }, { isUpgraded: true }, { expiresDate: undefined }])
      assert.equal(await report([await sign(over)]), "none", JSON.stringify(over));
    assert.deepEqual(calls, []);
  });
  test("sandbox counts unless switched off; sales switched off stop both", async () => {
    const sandbox = await sign({ environment: "Sandbox" });
    assert.equal(await report([sandbox], { IAP_HONOR_SANDBOX: "false" }), "none");
    assert.equal(await report([await sign()], { IAP_ENABLED: "false" }), "none");
    assert.deepEqual(calls, []);
    assert.equal(await report([sandbox]), "mine");
    assert.equal(calls.pop()[1]._transaction.environment, "sandbox");
  });
  test("a database without docs/storekit, and any other failure, are errors: never a silent 'nothing'", async () => {
    const failing = (error) => server.recordPurchases({ rpc: async () => ({ data: null, error }) }, A, bag([transactionText]), {}, options);
    await assert.rejects(failing({ code: "PGRST202" }), errors.isStoreNotReady);
    await assert.rejects(failing({ code: "57014" }), (e) => !errors.isStoreNotReady(e));
  });
  let transactionText;
  before(async () => (transactionText = await sign()));
  test("what the app sends is cut to signed texts, four at most", () => {
    const cut = products.signedPurchases({ held: ["a.b.c", "a.b.c", 5, "x", "a.b.d", "a.b.e", "a.b.f", "a.b.g"], past: "no", userId: B });
    assert.deepEqual(cut, { held: ["a.b.c", "a.b.d", "a.b.e", "a.b.f"], past: [], renewals: [] });
  });
});

const db = startMigratedDatabase();
after(() => db.stop?.());
const admin = {
  async rpc(name, args) {
    try {
      const list = Object.entries(args).map(([k, v]) => `${k} => ${v === null ? "null" : typeof v === "object" ? `${q(JSON.stringify(v))}::jsonb` : q(v)}`);
      return { data: db.json(`select public.${name}(${list}) as v`, { role: "service_role" })[0].v, error: null };
    } catch (e) {
      return { data: null, error: { message: e.message } };
    }
  },
  from: (table) => ({
    select: () => ({ eq: async (key, id) => ({ data: db.json(`select * from public.${table} where ${key} = ${q(id)}`, { role: "service_role" }), error: null }) }),
  }),
};

describe("from Apple's signature to Premium", { skip: db.skip || false }, () => {
  before(() => {
    db.sql(`alter table auth.users add column if not exists email_confirmed_at timestamptz;
      create table if not exists auth.identities (id uuid primary key default gen_random_uuid(), user_id uuid, provider text, provider_id text, identity_data jsonb);`);
    for (const f of ["drizzle/migrations/0002_store_entitlements.sql", "drizzle/migrations/0003_retire_store_entitlements.sql", "drizzle/migrations/0006_ai_reservations.sql", "drizzle/migrations/0007_store_server_sync.sql", "docs/storekit/2026-12-25-premium.sql"])
      db.sql(readFileSync(new URL(`../${f}`, import.meta.url), "utf8"));
    db.sql(`insert into auth.users (id, email) values ('${A}', 'a@example.test'), ('${B}', 'b@example.test');`);
  });
  const premium = (id) => db.json(`select public.app_access('${id}')->>'state' as v`)[0].v === "premium";

  // The real server functions around it: session, rate limit and Supabase are stand-ins, Apple's root is the test one.
  let limited = null;
  const fns = loadTs(`${L}entitlement.functions.ts`, {
    modules: {
      "@tanstack/react-start": { createServerFn() { let v = (d) => d; const b = { middleware: () => b, inputValidator: (f) => ((v = f), b), handler: (fn) => (a) => fn({ ...a, data: v(a.data) }) }; return b; } },
      "@/integrations/supabase/auth-middleware": { requireSupabaseAuth: {} },
      "@/lib/billing-flags": { paymentsClientToken: () => "pk_live_x" },
      "@/integrations/supabase/client.server": { supabaseAdmin: admin },
      "@/lib/api/ratelimit.server": { enforceRateLimit: async () => limited },
      "./apple-store.server": { recordPurchases: (a, u, p, e) => server.recordPurchases(a, u, p, e, options) },
      "./merge": merge, "./app-store-products": products, "./store-errors": errors, "./store-switch": storeSwitch,
    },
    globals: { process: { env: {} }, console: quiet },
  });
  const as = (userId) => ({ context: { userId, supabase: { from: () => ({ select: () => ({ eq: async () => ({ data: [], error: null }) }) }) } } });
  const sync = (userId, data) => fns.syncMyStoreEntitlement({ ...as(userId), data });

  test("bought on A: Premium for A; the same Apple Account signed in as B gets nothing and is told so", async () => {
    const held = [await sign({ appAccountToken: A })];
    const mine = await sync(A, { ...bag(held, [], [await renewal()]), userId: B });
    assert.deepEqual([mine.held, mine.entitlement.active, mine.entitlement.source, mine.entitlement.willRenew, mine.iapReady], ["mine", true, "apple", true, true]);
    const other = await sync(B, bag(held));
    assert.deepEqual([other.held, other.entitlement.active], ["other", false]);
    assert.deepEqual([premium(A), premium(B)], [true, false]);
  });

  test("a new phone: nothing local is needed, the same signed text restores it", async () => {
    assert.equal((await sync(A, bag([await sign({ appAccountToken: A, signedDate: SIGNED_AT + 1000 })]))).held, "mine");
  });

  test("Apple's notifications: refund, renewal, cancelling, billing grace", async () => {
    const notify = async (t, r) =>
      server.recordNotification(admin, { signedPayload: await signJws(chain, { notificationType: "ANY", signedDate: SIGNED_AT, data: { bundleId: "com.restpilotai.app", signedTransactionInfo: await sign({ appAccountToken: A, ...t }), ...(r && { signedRenewalInfo: await renewal(r) }) } }) }, {}, options);
    const status = async () => (await fns.getEntitlementStatus(as(A))).entitlement;
    assert.equal(await notify({ revocationDate: SIGNED_AT, signedDate: SIGNED_AT + 5000 }), "recorded");
    assert.equal((await status()).active, false);
    const next = { transactionId: "2000000000000009", purchaseDate: SIGNED_AT + 1, expiresDate: SIGNED_AT + 60 * DAY, signedDate: SIGNED_AT + 6000 };
    await notify(next, { signedDate: SIGNED_AT + 6000 });
    assert.equal((await status()).state, "active");
    await notify(next, { autoRenewStatus: 0, signedDate: SIGNED_AT + 7000 });
    const cancelled = await status();
    assert.deepEqual([cancelled.active, cancelled.willRenew], [true, false], "open to the end of the paid time");
    await notify({ ...next, purchaseDate: SIGNED_AT + 2, expiresDate: SIGNED_AT - DAY, signedDate: SIGNED_AT + 8000 }, { gracePeriodExpiresDate: SIGNED_AT + 5 * DAY, isInBillingRetryPeriod: true, signedDate: SIGNED_AT + 8000 });
    const grace = await status();
    assert.deepEqual([grace.active, grace.state, grace.willRenew], [true, "grace", true]);
    await notify({ ...next, purchaseDate: SIGNED_AT + 2, expiresDate: SIGNED_AT - DAY, signedDate: SIGNED_AT + 9000 }, { isInBillingRetryPeriod: true, signedDate: SIGNED_AT + 9000 });
    assert.equal((await status()).active, false);
    assert.equal(premium(A), false);
  });

  test("the notification address: unsigned 400, another app 200 without effect, our failure 5xx so Apple repeats", async () => {
    const route = (recordNotification) => loadTs("src/routes/api/public/app-store/notifications.ts", {
      modules: { "@tanstack/react-router": { createFileRoute: () => (o) => o }, "@/lib/entitlements/apple-jws": jws, "@/lib/entitlements/store-errors": errors,
        "@/lib/entitlements/apple-store.server": { recordNotification }, "@/integrations/supabase/client.server": { supabaseAdmin: admin } },
      globals: { console: quiet, process: { env: {} } },
    }).handleStoreNotification;
    const real = route((a, b, e) => server.recordNotification(a, b, e, options));
    const post = (body, handler = real) => handler(new Request("https://x.test/", { method: "POST", body: typeof body === "string" ? body : JSON.stringify(body) }));
    for (const body of ["nonsense", {}, { signedPayload: "a.b.c" }, { signedPayload: 7 }]) assert.equal((await post(body)).status, 400);
    assert.equal((await post("x".repeat(200_001))).status, 413);
    assert.equal((await post({ signedPayload: await signJws(chain, { notificationType: "TEST", signedDate: SIGNED_AT, data: { bundleId: "com.restpilotai.app" } }) })).status, 200);
    const elsewhere = await signJws(chain, { signedDate: SIGNED_AT, data: { bundleId: "com.other", signedTransactionInfo: await sign({ originalTransactionId: "42" }) } });
    assert.equal((await post({ signedPayload: elsewhere })).status, 200);
    assert.equal(db.json("select count(*)::int as n from public.apple_subscriptions where original_transaction_id = '42'")[0].n, 0);
    assert.equal((await post({}, route(async () => { throw new Error("db"); }))).status, 500);
    assert.equal((await post({}, route(async () => { throw new errors.StoreNotReadyError(); }))).status, 503);
  });

  test("too many reports: an explicit pause, nothing recorded", async () => {
    limited = new Response(null, { status: 429, headers: { "retry-after": "30" } });
    const answer = await sync(A, bag([]));
    limited = null;
    assert.equal(answer.retryAfterMs, 30_000);
  });

  test("App Review: a sandbox purchase opens Premium, and stays apart from real ones", async () => {
    const review = await sync(B, bag([await sign({ environment: "Sandbox", originalTransactionId: "77", appAccountToken: B, expiresDate: SIGNED_AT + 3_600_000 })]));
    assert.deepEqual([review.held, review.entitlement.active, review.entitlement.channels[0].environment], ["mine", true, "sandbox"]);
    assert.equal(db.json(`select public.has_active_subscription('${B}', 'live') as v`)[0].v, false);
    assert.equal(db.json(`select public.ai_remaining('${B}') as v`)[0].v, 500000);
  });
});
