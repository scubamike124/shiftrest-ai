// The AI gate and the meter follow the one access rule (public.app_access): the same in the app and on the website,
// and with no server setting at all. Runs the real gate and loader; Supabase is replaced by a small fake.
import assert from "node:assert/strict";
import test from "node:test";
import { makeLoader, read } from "./_ai-route-harness.mjs";

const U = "22222222-2222-4222-8222-222222222222";
const H = 3_600_000;
const iso = (ms) => new Date(Date.now() + ms).toISOString();
const FREE = { state: "free", reason: null, started_at: iso(-H), ends_at: iso(23 * H) };
const none = (reason) => ({ state: "none", reason });

/** `access`: what public.app_access answers; "missing": docs/storekit is not applied; "down": it cannot be read. */
function fakeDb({ access, subscribed = false, remaining, cap = null, used = 0 }) {
  const ok = (data) => Promise.resolve({ data, error: null });
  const rows = used ? [{ created_at: iso(-H / 2), allowance_units: used }] : [];
  return {
    rpc(name, args) {
      if (name === "app_access") {
        if (access === "missing") return Promise.resolve({ data: null, error: { code: "PGRST202" } });
        if (access === "down") return Promise.resolve({ data: null, error: { code: "57014" } });
        return ok(access);
      }
      if (name === "has_role") return ok(false);
      if (name === "has_active_subscription") return ok(subscribed && args.check_env === "live");
      if (name === "ai_remaining") return ok(remaining);
      if (name === "reserve_ai_budget") return ok(remaining >= args._units);
      if (name === "release_ai_budget") return ok(null);
      throw new Error("unexpected rpc " + name);
    },
    from(table) {
      const q = {
        select: () => q, eq: () => q, gt: () => q, order: () => q, limit: () => q,
        maybeSingle: () => ok(cap === null ? null : { ai_daily_token_cap: cap }),
        then: (res, rej) => ok(table === "ai_log" ? rows : []).then(res, rej),
      };
      return q;
    },
  };
}
const load = (env = {}) => makeLoader(
  { "@supabase/supabase-js": { createClient: () => null } },
  { Response, setTimeout, clearTimeout, console: { error() {}, warn() {} }, process: { env } },
);
const gate = (db, env) => load(env)("src/lib/ai/log.server.ts").requireAIBudget(U, db, { units: 2200 });

test("a subscriber is served with IAP_ENABLED unset, 'true' and 'false': Premium never hangs on a setting", async () => {
  for (const env of [{}, { IAP_ENABLED: "true" }, { IAP_ENABLED: "false" }])
    assert.equal(await gate(fakeDb({ access: { state: "premium" }, subscribed: true, remaining: 484_000, used: 16_000 }), env), null);
  for (const f of ["src/lib/ai/allowance.server.ts", "src/lib/ai/log.server.ts", "src/lib/ai/allowance.functions.ts", "src/lib/realtime/trial-usage.functions.ts"])
    assert.doesNotMatch(read(f), /IAP_ENABLED|isNativeAppRequest/, f);
  const { appSellsPremium } = load()("src/lib/entitlements/store-switch.ts");
  assert.deepEqual([{}, { IAP_ENABLED: "" }, { IAP_ENABLED: "true" }, { IAP_ENABLED: "false" }].map(appSellsPremium), [true, true, true, false]);
});

test("a refusal says what is true for this account, and only Premium hears that more frees up", async () => {
  const refusal = async (options) => {
    const res = await gate(fakeDb({ remaining: 0, ...options }));
    return [res.status, await res.json()];
  };
  for (const reason of ["not_started", "ended", "used_before"]) {
    const [status, body] = await refusal({ access: none(reason) });
    assert.deepEqual([status, body.code, body.reason], [403, "premium_required", reason]);
    assert.doesNotMatch(JSON.stringify(body), /frees up|next_free/);
  }
  const [status, body] = await refusal({ access: FREE, used: 30_000 });
  assert.deepEqual([status, body.code], [429, "free_access_limit"]);
  assert.doesNotMatch(JSON.stringify(body), /frees up|next_free/);
  for (const access of [{ state: "premium" }, "missing", "down"]) {
    const [s, b] = await refusal({ access, subscribed: true, used: 500_000 });
    assert.deepEqual([s, b.code, !!b.next_free_at], [429, "daily_limit", true], String(access.state ?? access));
  }
});

test("the meter: the free period as a whole, nothing for a closed account, a hand-raised allowance with its own size", async () => {
  const { loadAllowance } = load()("src/lib/ai/allowance.server.ts");
  const { meterView } = load()("src/lib/ai/allowance.ts");
  const show = async (options) => {
    const snapshot = await loadAllowance(fakeDb(options), U);
    return { snapshot, text: meterView({ status: "ready", snapshot }) };
  };
  const free = await show({ access: FREE, remaining: 15_000, used: 15_000 });
  assert.deepEqual([free.snapshot.cap, free.snapshot.nextFreeAt, free.text.percent], [30_000, null, 50]);
  const closed = await show({ access: none("ended"), remaining: 0 });
  assert.equal(closed.text.label, "Your free 24 hours are over.");
  for (const x of [free, closed]) assert.doesNotMatch(JSON.stringify(x.text), /frees up|frees/i);
  const personal = await show({ access: { state: "premium", reason: "personal" }, cap: 200_000, remaining: 100_000, used: 100_000 });
  assert.deepEqual([personal.snapshot.cap, personal.text.percent], [200_000, 50]);
  const paying = await show({ access: { state: "premium" }, subscribed: true, cap: 15_000, remaining: 400_000, used: 100_000 });
  assert.equal(paying.snapshot.cap, 500_000);
});

test("every customer AI route asks the one gate", () => {
  for (const f of ["ai", "insights", "swap", "stt", "brief", "tts", "tts-elevenlabs"])
    assert.match(read(`src/routes/api/${f}.ts`), /await requireAIBudget\([^)]*, hold\)/, f);
});
