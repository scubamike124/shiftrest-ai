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
  assert.deepEqual(admin.rpcCalls, ["reserve_ai_budget"]);
  assert.equal(calls, 0);
});
