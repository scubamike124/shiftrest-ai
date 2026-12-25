// Route A: inside the free iPhone app a website subscriber has the same AI
// allowance as everyone else (Guideline 3.1.3(b)). The website is unchanged.
// Runs the real gate and loader; Supabase is replaced by a small fake.
import assert from "node:assert/strict";
import test from "node:test";
import { makeLoader, read } from "./_ai-route-harness.mjs";

const U = "22222222-2222-4222-8222-222222222222";
const H = 3_600_000;
const APP = new Headers({ "user-agent": "Mozilla/5.0 (iPhone) Mobile/15E148 RestPilotApp/1.0.0" });
const WEB = new Headers({ "user-agent": "Mozilla/5.0 (iPhone) Safari/604.1" });

function gate(env = {}) {
  const load = makeLoader(
    { "@supabase/supabase-js": { createClient: () => null } },
    { Response, setTimeout, clearTimeout, console: { error() {}, warn() {} }, process: { env } },
  );
  return load("src/lib/ai/log.server.ts").requireAIBudget;
}

function fakeDb({ subscribed = false, roles = [], cap = null, used = 0, held = 0, fail = null } = {}) {
  const calls = [];
  const siteCap = roles.length ? Infinity : subscribed ? 500_000 : (cap ?? 15_000);
  const rows = used ? [{ created_at: new Date(Date.now() - H).toISOString(), allowance_units: used }] : [];
  const ok = (data) => Promise.resolve({ data, error: null });
  const holds = held ? [{ id: "another", units: held }] : [];
  return {
    calls,
    holds,
    rpc(name, args) {
      calls.push(name);
      if (fail === name) return Promise.resolve({ data: null, error: { message: "down" } });
      if (name === "has_role") return ok(roles.includes(args._role));
      if (name === "has_active_subscription") return ok(subscribed && args.check_env === "live");
      if (name === "ai_remaining") return ok(Math.max(0, Math.min(siteCap, 9e18) - used - held));
      if (name === "has_ai_budget") return ok(siteCap - used - held > 0);
      if (name === "reserve_ai_budget") {
        const fits = siteCap - used - held >= args._units;
        if (fits) holds.push({ id: args._id, units: args._units });
        return ok(fits);
      }
      if (name === "release_ai_budget") {
        holds.splice(holds.findIndex((h) => h.id === args._id), 1);
        return ok(null);
      }
      throw new Error("unexpected rpc " + name);
    },
    from(table) {
      const q = {
        select: () => q, eq: () => q, gt: () => q, order: () => q, limit: () => q,
        maybeSingle: () => ok(cap == null ? null : { ai_daily_token_cap: cap }),
        then: (res, rej) =>
          (fail === table
            ? Promise.resolve({ data: null, error: { message: "down" } })
            : ok(table === "ai_log" ? rows : table === "ai_reservations" ? [...holds] : [])
          ).then(res, rej),
      };
      return q;
    },
  };
}
const run = (db, headers, env, units = 2200) => gate(env)(U, db, { units }, headers);

test("a website subscriber over the free allowance is refused in the app and served on the website", async () => {
  const app = fakeDb({ subscribed: true, used: 14_000 });
  const res = await run(app, APP);
  assert.equal(res.status, 429);
  const body = await res.json();
  assert.equal(body.code, "daily_limit");
  assert.ok(body.next_free_at, "says when more frees up");
  assert.equal(app.holds.length, 0, "a refused request gives its hold back");
  assert.equal(await run(fakeDb({ subscribed: true, used: 14_000 }), WEB), null);
  assert.equal(await run(fakeDb({ subscribed: true, used: 14_000 }), undefined), null, "callers without a request keep the site's rule");
});

test("a website subscriber within the free allowance works in the app, through the normal reservation", async () => {
  const db = fakeDb({ subscribed: true, used: 5_000 });
  assert.equal(await run(db, APP), null);
  assert.equal(db.holds.length, 1, "held for the provider call");
  // 3,000 left and 2,200 needed: the request's own hold must not count against it.
  assert.equal(await run(fakeDb({ subscribed: true, used: 12_000 }), APP), null);
});

test("a free account's request waits for one round trip, not two", async () => {
  const db = fakeDb({ used: 1_000 });
  const before = [];
  const rpc = db.rpc;
  db.rpc = (name, args) => {
    before.push(name);
    return new Promise((r) => setTimeout(() => r(rpc.call(db, name, args)), 20));
  };
  const done = run(db, APP);
  await new Promise((r) => setTimeout(r, 5));
  assert.deepEqual(before.sort(), ["has_active_subscription", "has_active_subscription", "reserve_ai_budget"]);
  assert.equal(await done, null);
});

test("a free account: the database's own cap decides, with no extra usage read", async () => {
  const db = fakeDb({ used: 1_000 });
  assert.equal(await run(db, APP), null);
  assert.ok(!db.calls.includes("ai_remaining"));
  assert.equal((await run(fakeDb({ used: 14_000 }), APP)).status, 429);
});

test("a raised personal allowance (the review account) and the tester role count in the app", async () => {
  assert.equal(await run(fakeDb({ cap: 200_000, used: 50_000 }), APP), null);
  assert.equal(await run(fakeDb({ subscribed: true, cap: 200_000, used: 50_000 }), APP), null);
  assert.equal(await run(fakeDb({ subscribed: true, roles: ["tester"], used: 50_000 }), APP), null);
});

test("look-up failures and live holds are retryable (503), never a free pass and never 'used up'", async () => {
  for (const fail of ["ai_log", "ai_reservations", "has_role"])
    assert.equal((await run(fakeDb({ subscribed: true, used: 100, fail }), APP)).status, 503, fail);
  assert.equal((await run(fakeDb({ subscribed: true, used: 100, held: 14_000 }), APP)).status, 503);
});

test("with App Store purchases on, a subscriber keeps the full allowance in the app", async () => {
  assert.equal(await run(fakeDb({ subscribed: true, used: 14_000 }), APP, { IAP_ENABLED: "true" }), null);
});

test("every customer AI route and the meter tell the gate where the request came from", () => {
  for (const f of ["ai", "insights", "swap", "stt", "brief", "tts", "tts-elevenlabs"])
    assert.match(read(`src/routes/api/${f}.ts`), /requireAIBudget\([^)]*, hold, request\.headers\)/, f);
  assert.match(read("src/lib/ai/allowance.functions.ts"), /free: appUsesFreeAllowance\(getRequest\(\)\?\.headers\)/);
});
