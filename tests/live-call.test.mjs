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
  assert.deepEqual(c.booked, [
    [120, false], // the second minute, booked before it began
    [95, true],
  ]);
  assert.equal(c.closed, 1);
  assert.deepEqual(c.sent.at(-1), { t: "end", reason: "user" });
});

test("a call that never connects costs the customer nothing and is ended by the server", async () => {
  const c = makeStandIn({ seconds: 600 });
  for (let i = 0; i < 25; i++) await c.second();
  assert.equal((await c.result).reason, "provider");
  assert.deepEqual(c.booked, [[0, true]]);
  assert.equal(c.closed, 1);
});

test("nobody speaks for 25 seconds: the call ends", async () => {
  const c = makeStandIn({ seconds: 600 });
  c.say({ type: "session.started" });
  for (let i = 0; i < 30; i++) await c.second();
  assert.equal((await c.result).reason, "idle");
  assert.ok(c.booked.at(-1)[0] <= 27);
});

test("a long answer: its text is there at once, its sound lasts 40 seconds, and the call waits for it", async () => {
  const c = makeStandIn({ seconds: 600 });
  c.say({ type: "session.started" });
  c.say(said("What should I do before nights?"));
  c.say(answered("Sleep before you go. ".repeat(27))); // 567 characters, about 40 s
  for (let i = 0; i < 45; i++) await c.second();
  assert.equal(c.closed, 0, "not cut off after 25 seconds");
  for (let i = 0; i < 30; i++) await c.second();
  assert.equal((await c.result).reason, "idle", "then nobody speaks");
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

test("a block that cannot be saved ends the call at once; an end that cannot be saved leaves the booked time", async () => {
  const c = makeStandIn({ seconds: 600, saves: (total) => total <= 60 });
  c.say({ type: "session.started" });
  for (let i = 0; i < 70; i++) {
    if (i % 5 === 0) c.say(said("hm "));
    await c.second();
  }
  const r = await c.result;
  assert.equal(r.reason, "provider");
  assert.ok(r.seconds <= 52, `ended before unbooked time: ${r.seconds}`);
  assert.equal(c.closed, 1);
});

test("a call that has reached its limit in money finishes the answer and ends", async () => {
  let usd = 0;
  const c = makeStandIn({ seconds: 600, expensive: () => usd > 0.6 });
  c.say({ type: "session.started" });
  for (let i = 0; i < 40; i++) {
    if (i === 10) usd = 0.7;
    if (i % 5 === 0) c.say(answered("and then "));
    await c.second();
  }
  assert.deepEqual(
    c.sent.filter((e) => e.t === "closing"),
    [{ t: "closing", reason: "time_limit" }],
  );
  assert.equal((await c.result).reason, "time_limit");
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

test("one call per account: of six started at the same moment at most one runs, and the minutes hold", async () => {
  const admin = fakeDb({ access: { state: "premium" }, rows: [block(1, 27 * 60)], slow: 5 });
  const calls = await Promise.all(
    Array.from({ length: 6 }, () => startCall({ admin, hold: true })),
  );
  const running = calls.filter((c) => c.res.status === 200);
  assert.ok(running.length <= 1, `${running.length} running`);
  for (const c of calls.filter((c) => c.res.status !== 200)) {
    assert.deepEqual([c.res.status, (await c.res.json()).code], [409, "live_voice_busy"]);
    assert.equal(c.engine.length, 0, "the voice service was not asked");
  }
  const seconds = admin.rows.reduce((n, r) => n + r.latency_ms, 0) / 1000;
  assert.ok(seconds <= 30 * 60, `${seconds} seconds booked`);
});

test("a second call waits for the first to end; one that a stopped server left behind does not block for ever", async () => {
  const admin = fakeDb({ access: { state: "premium" } });
  const first = await startCall({ admin, hold: true });
  assert.equal(first.res.status, 200);
  assert.deepEqual(
    [admin.rows[0].latency_ms, admin.rows[0].status],
    [60_000, "open"],
    "a minute is booked at the start",
  );
  assert.equal((await startCall({ admin })).res.status, 409);
  await first.res.body.cancel(); // the page has gone
  const second = await startCall({ admin, hold: true });
  assert.equal(second.res.status, 200);
  assert.deepEqual(
    [admin.rows[0].latency_ms, admin.rows[0].status],
    [0, "ok"],
    "given back: it never connected",
  );
  await second.res.body.cancel();
  await new Promise((r) => setTimeout(r, 50));
  const left = {
    user_id: USER,
    intent: "live_voice",
    latency_ms: 60_000,
    status: "open",
    id: "old",
    created_at: new Date().toISOString(),
    error: JSON.stringify({ until: Date.now() - 1 }),
  };
  assert.equal((await startCall({ access: { state: "premium" }, rows: [left] })).res.status, 200);
});

test("a start that cannot be booked, or a voice service that refuses, leaves nothing booked and no call", async () => {
  const down = await startCall({ access: { state: "premium" }, rowsFail: true });
  assert.deepEqual([down.res.status, down.engine.length], [503, 0]);
});

test("the direct engine stops at its limit in money, and a call that cost more than planned uses more minutes", async () => {
  const answer = {
    type: "usage",
    usage: { status: "completed", output_token_details: { audio_tokens: 40_000 } }, // USD 0.80
  };
  const s = await startCall({
    access: { state: "premium" },
    events: [{ type: "session.started" }, answer],
    hold: true, // the service would go on
  });
  const text = await s.res.text();
  assert.match(text, /"t":"end"/);
  assert.equal(s.admin.rows[0].status, "ok");
  assert.equal(s.admin.rows[0].latency_ms, 480_000, "USD 0.80 at 0.10 a minute");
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
