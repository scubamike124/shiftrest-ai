import { test } from "node:test";
import assert from "node:assert/strict";
import { fakeDb, jsonRequest, loadRoute, makeLoader, USER } from "./_ai-route-harness.mjs";

test("incomplete cards release holds and usable cards without provider usage debit an estimate", async () => {
  const db = fakeDb();
  let content = { tip: "Unrelated" };
  const spy = {
    fetch: async () =>
      Response.json({ choices: [{ message: { content: JSON.stringify(content) } }] }),
  };
  const { post } = loadRoute("ai", { db, spy });
  for (const intent of ["right_now", "tomorrow_preview", "daily_review"]) {
    const r = await post({ request: jsonRequest({ intent, context: "working tonight" }) });
    assert.equal(r.status, 502);
  }
  assert.equal(db.aiLog.length, 0);
  assert.equal(db.rpcCalls.filter((n) => n === "release_ai_budget").length, 3);
  content = {
    action: "Rest",
    why: "Recovery",
    ctaLabel: "Plan",
    ctaRoute: "/plan",
    urgency: "now",
  };
  const r = await post({
    request: jsonRequest({ intent: "right_now", context: "working tonight" }),
  });
  assert.equal(r.status, 200);
  assert.ok(db.aiLog[0].reservation_id);
  assert.ok(db.aiLog[0].prompt_tokens > 0 && db.aiLog[0].completion_tokens > 0);
});

test("memory extraction must independently reserve funds, even after a successful reply", async () => {
  const admin = fakeDb({ budgetOk: false });
  let calls = 0;
  const { extractAndStoreMemories } = makeLoader(
    {
      "./gateway.server": {
        chatJSON: async () => {
          calls++;
          return { text: '{"memories":[]}' };
        },
      },
      "@supabase/supabase-js": {},
    },
    { Response, setTimeout, clearTimeout },
  )("src/lib/ai/memory-extractor.server.ts");
  await extractAndStoreMemories({ admin, userId: USER, userTurn: "Hi", assistantTurn: "Hello" });
  assert.deepEqual(admin.rpcCalls, ["reserve_ai_budget", "app_access"], "the second only says why it was refused");
  assert.equal(calls, 0);
});

test("only a missing migration uses the existing strict budget gate, and only until rollout", async () => {
  let clock = 1000;
  const { checkAIBudget } = makeLoader(
    { "@supabase/supabase-js": {} },
    { setTimeout, clearTimeout, Date: { now: () => clock }, console: { error() {} } },
  )("src/lib/ai/log.server.ts");
  const calls = [];
  const missing = {
    code: "PGRST202",
    message: "Could not find the function public.reserve_ai_budget in the schema cache",
  };
  let error = { code: "42501", message: "denied" };
  let data = false;
  const admin = {
    rpc: async (name) => {
      calls.push(name);
      return name === "reserve_ai_budget" ? { data, error } : { data, error: null };
    },
  };
  const check = (hold = { units: 100 }) => checkAIBudget(admin, USER, hold);
  assert.equal(await check(), "unavailable");
  assert.deepEqual(calls.splice(0), ["reserve_ai_budget"]);
  error = missing;
  assert.equal(await check(), "exhausted");
  assert.deepEqual(calls.splice(0), ["reserve_ai_budget", "has_ai_budget"]);
  data = true;
  const old = { units: 100 };
  assert.equal(await check(old), "ok");
  assert.equal(old.id, undefined);
  assert.deepEqual(calls.splice(0), ["has_ai_budget"]);
  clock += 61_000;
  error = null;
  const current = { units: 100 };
  assert.equal(await check(current), "ok");
  assert.ok(current.id);
  error = missing;
  assert.equal(await check(), "unavailable");
  assert.deepEqual(calls, ["reserve_ai_budget", "reserve_ai_budget"]);
});
