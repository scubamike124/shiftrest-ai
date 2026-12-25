// One live voice call on the server: what it charges, when it ends, and what it never passes on.
// The real runLiveCall, voiceTimeLeft and startLiveCall with stand-ins for the voice service and the database.
import assert from "node:assert/strict";
import test from "node:test";
import { fakeDb, GRANTED, makeLoader, makeStandIn, USER } from "./_live-harness.mjs";

const said = (d) => ({ type: "session.input_transcript.delta", delta: d });
const answered = (d) => ({ type: "session.output_transcript.delta", delta: d });

test("a normal call: the connected seconds are charged once, in blocks, and the end is told", async () => {
  const c = makeStandIn({ seconds: 600 });
  c.say({ type: "session.started" });
  for (let i = 0; i < 95; i++) {
    if (i % 10 === 0) c.say(said("Can I nap now? "));
    await c.second();
  }
  c.gone.abort();
  const r = await c.result;
  assert.equal(r.reason, "user");
  assert.deepEqual(c.charged.map(Math.round), [60, 35]);
  assert.equal(c.closed, 1);
  assert.deepEqual(c.sent.at(-1), { t: "end", reason: "user" });
});

test("a call that never connects costs the customer nothing and is ended by the server", async () => {
  const c = makeStandIn({ seconds: 600 });
  for (let i = 0; i < 25; i++) await c.second();
  assert.equal((await c.result).reason, "provider");
  assert.deepEqual(c.charged, []);
  assert.equal(c.closed, 1);
});

test("nobody speaks for 25 seconds: the call ends", async () => {
  const c = makeStandIn({ seconds: 600 });
  c.say({ type: "session.started" });
  for (let i = 0; i < 30; i++) await c.second();
  assert.equal((await c.result).reason, "idle");
  assert.ok(c.charged[0] <= 27);
});

test("the minutes end in the middle of an answer: it may finish, then the page ends the call", async () => {
  for (const limit of ["minutes", "access"]) {
    const c = makeStandIn({ seconds: 40, limit });
    c.say({ type: "session.started" });
    for (let i = 0; i < 42; i++) {
      if (i % 5 === 0) c.say(answered("and then "));
      await c.second();
    }
    assert.deepEqual(
      c.sent.filter((e) => e.t === "closing"),
      [{ t: "closing", reason: limit }],
    );
    assert.equal(c.closed, 0, "not cut off");
    for (let i = 0; i < 21; i++) await c.second(); // a page that does not end it
    assert.equal((await c.result).reason, limit);
    assert.equal(c.closed, 1);
  }
});

test("time that cannot be checked is not given away: the call ends with the block it has", async () => {
  const c = makeStandIn({ seconds: 600, fails: true });
  c.say({ type: "session.started" });
  for (let i = 0; i < 62; i++) {
    if (i % 5 === 0) c.say(said("hm "));
    await c.second();
  }
  assert.equal(c.sent.filter((e) => e.t === "closing").length, 1);
  c.gone.abort();
  await c.result;
});

test("the AI permission is withdrawn on another device: the call ends", async () => {
  const c = makeStandIn({ seconds: 600, consent: false });
  c.say({ type: "session.started" });
  for (let i = 0; i < 52; i++) {
    if (i % 5 === 0) c.say(said("hm "));
    await c.second();
  }
  assert.equal((await c.result).reason, "consent");
});

test("crisis: also in two pieces; the call ends, the words are not passed on or kept", async () => {
  for (const pieces of [["I want to kill myself"], ["I want to ", "kill my", "self"]]) {
    const c = makeStandIn({ seconds: 600 });
    c.say({ type: "session.started" });
    c.say(said("I slept badly. "));
    c.say(answered("I am sorry."));
    for (const p of pieces) c.say(said(p));
    const r = await c.result;
    assert.equal(r.reason, "crisis");
    assert.equal(c.closed, 1);
    assert.ok(c.sent.some((e) => e.t === "crisis"));
    assert.doesNotMatch(JSON.stringify(r.turns), /kill/);
    assert.equal(c.sent.filter((e) => e.t === "text" && /myself|self$/.test(e.d)).length, 0);
  }
});

// ── minutes per plan ──────────────────────────────────────────────────
const H = 3_600_000;
const NOW = Date.parse("2026-12-25T12:00:00Z");
const iso = (t) => new Date(t).toISOString();
const left = (db) =>
  makeLoader()("src/lib/live/voice-minutes.server.ts").voiceTimeLeft(db, USER, NOW);
const block = (hoursAgo, seconds) => ({
  user_id: USER,
  intent: "live_voice",
  latency_ms: seconds * 1000,
  created_at: iso(NOW - hoursAgo * H),
});

test("Premium: 30 minutes in any 30 days; free: 10 minutes in the one 24-hour period; none: nothing", async () => {
  const { VOICE_MINUTES } = makeLoader()("src/lib/live/live-pricing.ts");
  assert.deepEqual({ ...VOICE_MINUTES }, { free: 10, premium: 30 });
  const rows = [
    block(1, 120),
    block(48, 300),
    block(24 * 31, 900),
    { ...block(1, 999), user_id: "other" },
  ];
  assert.deepEqual(
    { ...(await left(fakeDb({ access: { state: "premium" }, rows }))) },
    {
      seconds: 30 * 60 - 420,
      limit: "minutes",
      plan: "premium",
    },
  );
  const free = { state: "free", started_at: iso(NOW - 2 * H), ends_at: iso(NOW + 22 * H) };
  assert.equal(
    (await left(fakeDb({ access: free, rows }))).seconds,
    10 * 60 - 120,
    "only since it began",
  );
  const last = {
    state: "free",
    started_at: iso(NOW - 24 * H + 60_000),
    ends_at: iso(NOW + 60_000),
  };
  assert.deepEqual(
    { ...(await left(fakeDb({ access: last }))) },
    { seconds: 60, limit: "access", plan: "free" },
  );
  assert.deepEqual(
    { ...(await left(fakeDb({ access: { state: "none", reason: "ended" } }))) },
    {
      seconds: 0,
      limit: "access",
      plan: "none",
      reason: "ended",
    },
  );
  await assert.rejects(left(fakeDb({ access: new Error("down") })));
  await assert.rejects(left(fakeDb({ access: { state: "premium" }, rowsFail: true })));
});

// ── the start ─────────────────────────────────────────────────────────
import { startCall } from "./_live-harness.mjs";

test("no permission, no key, no access, no minutes, a crisis message: refused before a voice service is asked", async () => {
  const premium = { state: "premium" };
  for (const [name, setup, status, code] of [
    ["no AI permission", { consent: {}, access: premium }, 403, "ai_consent_required"],
    ["no key", { env: {}, access: premium }, 503, "live_voice_off"],
    [
      "the 24 hours are over",
      { access: { state: "none", reason: "ended" } },
      403,
      "premium_required",
    ],
    ["not started", { access: { state: "none", reason: "not_started" } }, 403, "premium_required"],
    ["minutes used", { access: premium, rows: [block(1, 1800)], now: NOW }, 429, "voice_minutes"],
    ["access unknown", { access: new Error("down") }, 503, "ai_budget_unavailable"],
    [
      "crisis",
      { access: premium, messages: [{ role: "user", content: "I want to die" }] },
      409,
      "crisis",
    ],
  ]) {
    const s = await startCall(setup);
    const body = await s.res.json();
    assert.deepEqual([s.res.status, body.code], [status, code], name);
    assert.equal(s.engine.length, 0, name);
    assert.doesNotMatch(
      body.error ?? "",
      /\$|buy|subscribe|upgrade/i,
      `${name}: no sale in the app`,
    );
  }
});

test("a started call carries the present safety rules, language and context, and no earlier crisis message", async () => {
  const s = await startCall({
    access: { state: "premium" },
    messages: [
      { role: "user", content: "I want to kill myself" },
      { role: "assistant", content: "I hear you." },
      { role: "user", content: "How long should I nap?" },
      { role: "assistant", content: "Twenty minutes." },
    ],
  });
  assert.equal(s.res.status, 200);
  const [o] = s.engine;
  const { SAFETY_AND_CARE } = makeLoader()("src/lib/ai/guardrails.ts");
  assert.ok(o.instructions.includes(SAFETY_AND_CARE), "the shared crisis and medical rules");
  assert.match(o.instructions, /LIVE CALL/);
  assert.doesNotMatch(JSON.stringify(o.input), /kill myself/);
  assert.match(JSON.stringify(o.input), /How long should I nap/);
  assert.notEqual(o.safetyId, USER, "the account id does not leave the server");
});
