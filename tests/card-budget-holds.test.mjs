import test from "node:test";
import assert from "node:assert/strict";
import { fakeDb, jsonRequest, loadRoute, USER } from "./_ai-route-harness.mjs";

function runRoute(file) {
  let content;
  let active;
  const events = [];
  const db = fakeDb();
  db.auth.getClaims = db.auth.getUser = async () => {
    throw Error("redundant authentication");
  };
  async function settle(user, row, hold) {
    assert.equal(user, USER);
    assert.equal(row.intent, file);
    assert.equal(hold, active);
    await new Promise((resolve) => setTimeout(resolve, 2));
    events.push("settled");
    delete hold.release;
  }
  const budget = {
    estimateTextTokens: (n) => Math.ceil(n / 4),
    async requireAIBudget(user, admin, hold) {
      assert.equal(user, USER);
      assert.equal(hold.units, 1800);
      active = hold;
      events.push("reserved");
      hold.release = async () => {
        events.push("released");
      };
      return null;
    },
    recordAIUsage: (user, row, admin, hold) => settle(user, row, hold),
    logAIRequest: (admin, row, hold) => settle(row.user_id, row, hold),
  };
  const spy = {
    async fetch() {
      events.push("provider");
      if (content instanceof Error) throw content;
      return Response.json({ choices: [{ message: { content } }] });
    },
  };
  const { post } = loadRoute(file, { db, spy, stubs: { "@/lib/ai/log.server": budget } });
  return async (output) => {
    content = output;
    events.length = 0;
    const request = jsonRequest({ plan: "Night shift", context: "Night shift" }, "/api/" + file);
    const response = await post({ request });
    return { status: response.status, body: await response.json(), events };
  };
}

for (const [file, valid] of [
  ["insights", JSON.stringify({ headline: "Rest before your shift" })],
  [
    "swap",
    JSON.stringify({
      verdict: "skip_it",
      cost: "high",
      summary: "Rest now",
      naps: [],
      risks: ["Fatigue"],
    }),
  ],
  ["brief", "Allow time for rest."],
]) {
  test(file + " settles only usable results and releases on failure", async () => {
    const run = runRoute(file);
    const bad = ["", "  ", null, "{}", "[]", "null", new Error("provider down")];
    if (file !== "brief") bad.push("{", "{}", "[]", '{"headline":"   "}', '{"tip":"Not a card"}');
    for (const reply of bad) {
      const { status, body, events } = await run(reply);
      assert.deepEqual(events, ["reserved", "provider", "released"]);
      if (file === "brief") assert.equal(body.fallback, true);
      else assert.ok(status >= 500);
    }
    const { status, events } = await run(valid);
    assert.equal(status, 200);
    assert.deepEqual(events, ["reserved", "provider", "settled"]);
  });
}
