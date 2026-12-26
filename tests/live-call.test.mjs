// One live voice call on the server: what it charges, when it ends, and what it never passes on.
// The real runLiveCall and startLiveCall with stand-ins for the voice service and the database.
import assert from "node:assert/strict";
import test from "node:test";
import { read } from "./_ai-route-harness.mjs";
import { fakeDb, makeLoader, makeStandIn, startCall, USER } from "./_live-harness.mjs";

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

test("the minutes or the money end in the middle of an answer: it may finish, then the page ends the call", async () => {
  for (const [limit, setup] of [
    ["minutes", { seconds: 40 }],
    ["access", { seconds: 40, limit: "access" }],
    ["budget", { seconds: 600, money: () => "budget" }],
    ["off", { seconds: 600, money: () => "off" }], // the day's money of all customers
  ]) {
    const c = makeStandIn(setup);
    c.say({ type: "session.started" });
    for (let i = 0; i < 62; i++) {
      if (i % 5 === 0 && !c.closed) c.say(answered("and then "));
      await c.second();
      if (c.sent.some((e) => e.t === "closing")) break;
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
  makeLoader(
    { ws: {} },
    { process: { env: {} } },
  )("src/lib/live/voice-minutes.server.ts").voiceTimeLeft(db, USER, NOW);
const voiceRow = (hoursAgo, seconds) => ({
  user_id: USER,
  intent: "voice_call",
  latency_ms: seconds * 1000,
  created_at: iso(NOW - hoursAgo * H),
});

test("Premium: 30 minutes in any 30 days; free: 10 minutes in the one 24-hour period; none: nothing", async () => {
  const { VOICE_MINUTES } = makeLoader()("src/lib/live/live-pricing.ts");
  assert.deepEqual({ ...VOICE_MINUTES }, { free: 10, premium: 30 });
  const rows = [
    voiceRow(1, 120),
    voiceRow(48, 300),
    voiceRow(24 * 31, 900),
    { ...voiceRow(1, 999), user_id: "other" },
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

test("testers and admins: the Premium minutes and the dollar for all tests, whichever ends first", async () => {
  const rows = [voiceRow(1, 1000)];
  assert.deepEqual(
    { ...(await left(fakeDb({ rows }))) },
    { seconds: 800, limit: "minutes", plan: "test" },
  );
  const poor = await startCall({ rows: [check(0.95)] });
  assert.deepEqual([poor.res.status, (await poor.res.json()).code], [429, "live_voice_budget"]);
  const tired = await startCall({ rows: [block(1, 1800)] });
  assert.deepEqual([tired.res.status, (await tired.res.json()).code], [429, "live_voice_minutes"]);
});

test("customers do not use up the test money, and it does not stop them", async () => {
  const premium = { state: "premium" };
  const s = await startCall({ access: premium, rows: [check(0.99)], hold: true });
  assert.equal(s.res.status, 200);
  assert.equal(s.admin.rows.at(-1).intent, "voice_call");
  await s.res.body.cancel();
  const t = await startCall({ rows: [{ ...voiceRow(1, 60), error: '{"usd":5}' }], hold: true });
  assert.equal(t.res.status, 200, "a customer's talk is not a test");
  await t.res.body.cancel();
});

test("a customer who cannot start a talk gets the usual voice: no key, minutes used up; without access the live page says so", async () => {
  const premium = { state: "premium" };
  const ready = async (setup) => (await startCall({ only: "ready", ...setup })).ready;
  assert.equal(await ready({ access: premium }), true);
  assert.equal(await ready({ access: premium, env: {} }), false);
  assert.equal(await ready({ access: premium, rows: [block(1, 1790)] }), false);
  assert.equal(await ready({ access: premium, rows: [check(5)] }), true);
  assert.equal(await ready({ access: { state: "none", reason: "ended" } }), true);
  const down = await startCall({
    access: premium,
    refuse: Object.assign(new Error("secret"), { code: "insufficient_quota", httpStatus: 429 }),
  });
  const body = await down.res.json();
  assert.equal(body.code, "live_voice_refused");
  assert.match(body.error, /isn't available right now\. Tap the mic and we go on/);
  assert.doesNotMatch(body.error, /quota|429/);
  const none = await startCall({ access: { state: "none", reason: "ended" } });
  assert.deepEqual([none.res.status, (await none.res.json()).code], [403, "premium_required"]);
  assert.equal(none.engine.length, 0);
});

test("a customer's call that cost more than planned uses more minutes", async () => {
  const s = await startCall({
    access: { state: "premium" },
    events: [{ type: "session.started" }, usedUp(40_000)], // USD 0.80
  });
  await s.res.text();
  assert.equal(s.admin.rows[0].latency_ms, 480_000, "at 0.10 a minute");
});

// ── the start ─────────────────────────────────────────────────────────
const block = (hoursAgo, seconds, usd = 0) => ({
  user_id: USER,
  intent: "live_voice",
  latency_ms: seconds * 1000,
  created_at: new Date(Date.now() - hoursAgo * 3_600_000).toISOString(),
  error: JSON.stringify({ engine: "direct", usd }),
});
const check = (usd) => ({
  user_id: "somebody else",
  intent: "voice_check_call",
  latency_ms: 20_000,
  created_at: new Date().toISOString(),
  error: JSON.stringify({ engine: "gateway", usd }),
});
const facts = (row) => JSON.parse(row.error);
const usedUp = (tokens) => ({
  type: "usage",
  usage: {
    status: "completed",
    input_token_details: { audio_tokens: 0 },
    output_token_details: { audio_tokens: tokens },
  },
});
const started = { type: "session.started" };

test("refused before a voice service is asked, each in one plain sentence", async () => {
  for (const [name, setup, status, code, words] of [
    ["no AI permission", { consent: {} }, 403, "ai_consent_required", /permission|AI/],
    [
      "voice A without its key",
      { env: {} },
      503,
      "live_voice_off",
      /The live voice cannot start: the key OPENAI_API_KEY is not set/,
    ],
    [
      "voice B without its key",
      { env: {}, engineName: "gateway" },
      503,
      "live_voice_off",
      /The second live voice cannot start: the key LOVABLE_API_KEY is not set/,
    ],
    ["minutes used", { rows: [block(1, 1800)] }, 429, "live_voice_minutes", /minutes are used up/],
    [
      "money used by the voice check",
      { rows: [check(0.95)] },
      429,
      "live_voice_budget",
      /\$1\.00 for voice tests is used up\. Tap the mic/,
    ],
    [
      "money cannot be read",
      { rows: [{ ...check(0), error: '{"usd":"free"}' }] },
      503,
      "ai_budget_unavailable",
      /try again/,
    ],
    ["books cannot be read", { rowsFail: true }, 503, "ai_budget_unavailable", /try again/],
    ["crisis", { messages: [{ role: "user", content: "I want to die" }] }, 409, "crisis", /crisis/],
  ]) {
    const s = await startCall(setup);
    const body = await s.res.json();
    assert.deepEqual([s.res.status, body.code], [status, code], name);
    assert.match(body.error, words, name);
    assert.equal(s.engine.length, 0, name);
    for (const r of s.admin.rows.filter((r) => r.id))
      assert.equal(facts(r).usd, 0, `${name}: nothing booked`);
  }
});

test("one dollar for all calls together: the check's and this page's, whoever makes them, booked before the call", async () => {
  const s = await startCall({ rows: [check(0.5), block(700, 10, 0.37)], hold: true });
  assert.equal(s.res.status, 200, "0.87 + 0.12 fits");
  assert.deepEqual(facts(s.admin.rows.at(-1)).usd, 0.12);
  await s.res.body.cancel();
  const no = await startCall({ rows: [check(0.5), block(700, 10, 0.39)] });
  assert.deepEqual([no.res.status, no.engine.length], [429, 0]);
  const b = await startCall({ engineName: "gateway", rows: [check(0.93)] });
  assert.equal(b.res.status, 200, "a minute of voice B and its closing: 0.0625");
  await b.res.text();
});

test("the real cost replaces the booked one; what is not known stays at the most", async () => {
  const end = async (events, more = {}) => {
    const s = await startCall({ events: [started, ...events], ...more });
    await s.res.text();
    return facts(s.admin.rows[0]);
  };
  const whole = await end([said("Can I nap?"), answered("Yes."), usedUp(500)]);
  assert.ok(whole.usd >= 0.01 && whole.usd < 0.011, `${whole.usd}`);
  assert.deepEqual([whole.answers, whole.cut, whole.engine], [1, 0, "direct"]);
  assert.equal(
    (await end([said("Can I nap?"), answered("Yes, you")])).usd,
    0.12,
    "ended during an answer",
  );
  assert.equal(
    (
      await end([
        said("Can I nap?"),
        answered("Yes."),
        { type: "usage", usage: { status: "completed" } },
      ])
    ).usd,
    0.12,
    "a report without tokens",
  );
  const second = await end([
    said("Can I nap?"),
    answered("Yes."),
    usedUp(500),
    said("And tomorrow?"),
  ]);
  assert.ok(
    Math.abs(second.usd - 0.06) < 0.001,
    `${second.usd}: the answer nobody saw yet is counted`,
  );
  const near = await end([
    said("Can I nap?"),
    answered("Yes."),
    usedUp(5000),
    said("And tomorrow?"),
  ]);
  assert.ok(Math.abs(near.usd - 0.12) < 0.001, `${near.usd}: but not more than was booked`);
  assert.equal((await end([])).usd, 0.03, "nobody said anything");
  const b = (await end([], { engineName: "gateway" })).usd;
  assert.ok(b >= 0.0125 && b < 0.0127, `${b}: voice B is booked 15 seconds for closing`);
  const refused = await startCall({
    refuse: Object.assign(new Error("secret text"), {
      code: "insufficient_quota",
      httpStatus: 429,
    }),
  });
  assert.match(
    (await refused.res.json()).error,
    /The live voice could not start: the voice service refused \(429 insufficient_quota\)/,
  );
  assert.equal(facts(refused.admin.rows[0]).usd, 0);
  assert.doesNotMatch(JSON.stringify(refused.admin.rows), /secret text/);
  const unclear = await startCall({
    refuse: Object.assign(new Error(), { code: "network_error" }),
  });
  assert.equal(facts(unclear.admin.rows[0]).usd, 0.12);
});

test("when no call can start any more, the Companion of before comes back", async () => {
  const ready = async (setup) => (await startCall({ only: "ready", ...setup })).ready;
  assert.equal(await ready({}), true);
  assert.equal(await ready({ env: {} }), false, "no key");
  assert.equal(await ready({ rows: [check(0.95)] }), false, "money");
  assert.equal(await ready({ rows: [check(0.88)] }), true);
  assert.equal(await ready({ rows: [check(0.9)] }), false, "0.12 is booked at the start");
  assert.equal(
    await ready({ env: { LOVABLE_API_KEY: "example" } }),
    false,
    "not the other service",
  );
  assert.equal(await ready({ rows: [block(1, 1790)] }), false, "minutes");
  await assert.rejects(ready({ rowsFail: true }));
});

test("the money limit of one call ends it, although the service would go on", async () => {
  const s = await startCall({ events: [started, usedUp(13_000)], hold: true }); // USD 0.26
  assert.match(await s.res.text(), /"t":"end"/);
  assert.equal(s.admin.rows[0].status, "ok");
  assert.ok(facts(s.admin.rows[0]).usd >= 0.26);
});

test("no word that was said is stored, only numbers and codes", async () => {
  const s = await startCall({
    events: [started, said("My name is Kim"), answered("Hello Kim."), usedUp(100)],
  });
  await s.res.text();
  assert.doesNotMatch(JSON.stringify(s.admin.rows), /Kim|name/);
  assert.ok(s.admin.rows.every((r) => r.prompt_tokens === 0 && r.completion_tokens === 0));
});

test("one call per account: of six started at the same moment the newest runs, and the minutes hold", async () => {
  const admin = fakeDb({ rows: [block(1, 27 * 60)], slow: 5 });
  const calls = await Promise.all(
    Array.from({ length: 6 }, () => startCall({ admin, hold: true })),
  );
  const running = calls.filter((c) => c.res.status === 200);
  assert.equal(running.length, 1);
  assert.equal(admin.rows.filter((r) => r.status === "open").length, 1);
  assert.equal([...admin.provider.values()].filter((s) => s === "running").length, 1);
  for (const c of calls.filter((c) => c.res.status !== 200))
    assert.match((await c.res.json()).code, /^live_voice_(replaced|minutes)$/);
  assert.ok(admin.rows.reduce((n, r) => n + r.latency_ms, 0) <= 30 * 60_000);
  await running[0].res.body.cancel();
});

// The first evening on an iPhone: four talks stayed "running" in the books, because the hosting had stopped
// their server when the page ended them, and the owner was told to be talking somewhere else.
const A = "00000000-0000-4000-8000-00000000000a";
const B = "00000000-0000-4000-8000-00000000000b";

test("the server is stopped right after the call has begun: the page's word ends it, with the real figures", async () => {
  let at = Date.now();
  const now = () => at;
  const admin = fakeDb({});
  const server = {};
  const one = await startCall({ admin, server, now, call: A, hold: true });
  assert.equal(one.res.status, 200);
  assert.deepEqual([admin.rows[0].latency_ms, admin.rows[0].status], [60_000, "open"]);
  server.gone = true;
  at += 12_000;
  await startCall({ admin, now, report: { call: A, engine: "direct", idle: true } });
  const [row] = admin.rows;
  assert.deepEqual([row.status, row.latency_ms], ["ok", 12_000], "not the minute that was booked");
  assert.ok(facts(row).usd < 0.001, `${facts(row).usd}: nobody has talked`);
  assert.equal(admin.provider.get("rtc_1"), "ended");
  const two = await startCall({ admin, now, call: B, hold: true });
  assert.equal(two.res.status, 200);
  await two.res.body.cancel();
});

test("nobody has ended the last call: the same account simply starts again, and the last one is ended", async () => {
  let at = Date.now();
  const now = () => at;
  const admin = fakeDb({});
  const server = {};
  await startCall({ admin, server, now, call: A, hold: true, events: [started, usedUp(500)] });
  await new Promise((r) => setTimeout(r, 20)); // the cost of the answer is in the books at once
  server.gone = true;
  at += 5000;
  const two = await startCall({ admin, now, call: B, hold: true });
  assert.equal(two.res.status, 200);
  const [old, mine] = admin.rows;
  assert.deepEqual([old.status, old.latency_ms, mine.status], ["ok", 5000, "open"]);
  // One answer of 0.01, and one that may have been on its way.
  assert.ok(Math.abs(facts(old).usd - 0.0602) < 0.001, `${facts(old).usd}`);
  assert.deepEqual([...admin.provider.values()], ["ended", "running"]);
  await two.res.body.cancel();
});

test("a server that still runs notices that its call was ended, and does not write over it", async () => {
  const admin = fakeDb({});
  const one = await startCall({ admin, call: A, hold: true });
  const two = await startCall({ admin, call: B, hold: true });
  assert.equal(two.res.status, 200);
  assert.match(await one.res.text(), /"t":"end"/);
  assert.equal(facts(admin.rows[0]).reason, "next_call");
  await two.res.body.cancel();

  let known = true;
  const c = makeStandIn({ seconds: 600, alive: async () => known });
  c.say({ type: "session.started" });
  for (let i = 0; i < 15; i++) await c.second();
  assert.equal(c.closed, 0);
  known = false;
  for (let i = 0; i < 11; i++) await c.second();
  assert.equal((await c.result).reason, "elsewhere", "Voice B cannot be ended from outside");
});

test("stopped while it was still connecting, or ended by the page before that: no minute is lost, a small sum is counted", async () => {
  const left = (over) => ({
    ...block(0, 60, 0.12),
    id: A,
    status: "open",
    error: JSON.stringify({
      v: 2,
      engine: "direct",
      usd: 0.12,
      until: Date.now() + 100_000,
      ...over,
    }),
  });
  const s = await startCall({ rows: [left()], call: B, hold: true });
  assert.equal(s.res.status, 200);
  assert.deepEqual([s.admin.rows[0].latency_ms, facts(s.admin.rows[0]).usd], [0, 0.03]);
  await s.res.body.cancel();

  const admin = fakeDb({});
  await startCall({ admin, report: { call: A, engine: "direct" } });
  const late = await startCall({ admin, call: A });
  assert.deepEqual([late.res.status, late.engine.length], [503, 0], "the page has gone already");
  assert.equal(admin.rows.length, 1);

  const other = { ...left({ until: Date.now() - 1 }), user_id: "somebody else" };
  const full = [check(0.8), other];
  assert.equal((await startCall({ rows: full, only: "ready" })).ready, true);
  assert.equal(facts(other).usd, 0.03, "what a lost call had booked is free again");
});

test("a call left open by the version before: its minutes come back, its booked cost stays counted", async () => {
  const old = {
    ...block(0, 180),
    id: A,
    status: "open",
    error: JSON.stringify({ engine: "direct", usd: 0.19, until: Date.now() - 1 }),
  };
  await startCall({ rows: [old], only: "ready" });
  assert.deepEqual([old.status, old.latency_ms, facts(old).usd], ["ok", 0, 0.19]);
});

test("a call ended from outside never counts less than the voice service has reported", async () => {
  const row = {
    ...block(0, 60),
    id: A,
    status: "open",
    error: JSON.stringify({
      v: 2,
      engine: "direct",
      usd: 0.12,
      used: 0.15,
      began: Date.now() - 5000,
      seen: Date.now(),
      until: Date.now() + 100_000,
    }),
  };
  await startCall({ rows: [row], report: { call: A, engine: "direct", idle: true } });
  assert.equal(facts(row).usd, 0.15);
});

test("a typed message in a talk reaches the crisis rule and the memory once, and is not sent back as spoken", async () => {
  const { translate } = makeLoader(
    { ws: {} },
    { process: { env: {} } },
  )("src/lib/live/realtime-control.server.ts");
  const heard = new Set();
  const item = (id, text) => ({ id, content: [{ type: "input_text", text }] });
  const typed = item("typed_1", "I want to die");
  const [e, ...more] = [
    { type: "conversation.item.created", item: item("item_9", "from the history") },
    { type: "conversation.item.added", item: typed },
    { type: "conversation.item.done", item: typed },
  ].flatMap((x) => translate(x, heard));
  assert.equal(more.length, 0);
  assert.equal(e.typed, true);
  const c = makeStandIn({ seconds: 600 });
  c.say({ type: "session.started" });
  c.say(e);
  assert.equal((await c.result).reason, "crisis");

  const d = makeStandIn({ seconds: 600 });
  d.say({ type: "session.started" });
  d.say({ ...e, delta: "And coffee?" });
  await d.second();
  assert.deepEqual(
    d.sent.at(-2)?.t === "text" ? d.sent.at(-2) : d.sent.find((x) => x.t === "text"),
    {
      t: "text",
      who: "user",
      d: "And coffee?",
      from: null,
      typed: true,
    },
  );
  d.gone.abort();
  assert.equal((await d.result).turns.at(-1).content, "And coffee?");
});

test("nobody can end the call of another account", async () => {
  const rows = [{ ...block(0, 60, 0.12), id: A, status: "open", user_id: "somebody else" }];
  await startCall({ rows, report: { call: A, engine: "direct" } });
  assert.equal(rows[0].status, "open");
});

test("a started call carries the present safety rules and context, and no earlier crisis message", async () => {
  const s = await startCall({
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
  assert.doesNotMatch(JSON.stringify(o.input), /kill myself/);
  assert.match(JSON.stringify(o.input), /How long should I nap/);
  assert.notEqual(o.safetyId, USER, "the account id does not leave the server");
});

test("the talks of all customers together have a limit for the day; then everybody has the usual voice", async () => {
  const { CUSTOMER_DAILY_USD } = makeLoader()("src/lib/live/voice-money.server.ts");
  const access = { state: "premium" };
  const talk = (usd, more = {}) => ({
    ...block(1, 60, usd),
    id: crypto.randomUUID(),
    user_id: "somebody else",
    intent: "voice_call",
    status: "ok",
    ...more,
  });
  const start = (rows, more) => startCall({ access, rows, ...more });
  const ready = async (rows) => (await start(rows, { only: "ready" })).ready;
  // A minute is booked at 0.12 before it begins.
  assert.equal(await ready([talk(CUSTOMER_DAILY_USD - 0.13)]), true);
  assert.equal(await ready([talk(CUSTOMER_DAILY_USD - 0.11)]), false);
  const no = await start([talk(CUSTOMER_DAILY_USD - 0.11)]);
  assert.deepEqual([no.res.status, no.engine.length], [429, 0]);
  const said = await no.res.json();
  assert.equal(said.code, "live_voice_off");
  assert.match(
    said.error,
    /isn't available right now\. Tap the mic and we go on with the usual voice/,
  );
  assert.equal(facts(no.admin.rows.at(-1)).usd, 0, "nothing stays booked");
  // Read to the last page; pages that say they are over before any talk has begun are no money, and no
  // number of them switches the voice off.
  const many = (n, usd, more) => Array.from({ length: n }, () => talk(usd, more));
  assert.equal(await ready(many(2500, CUSTOMER_DAILY_USD / 2500)), false);
  assert.equal(await ready(many(2500, CUSTOMER_DAILY_USD / 5000)), true);
  assert.equal(await ready(many(12_000, 0, { model: "none" })), true);
  // Yesterday's money, and what the tests cost, do not count; what cannot be read starts nothing.
  const old = { created_at: new Date(Date.now() - 25 * 3_600_000).toISOString() };
  assert.equal(await ready([talk(CUSTOMER_DAILY_USD, old), check(0.99)]), true);
  assert.equal((await start([talk(0, { error: '{"usd":"free"}' })])).res.status, 503);
  // A call that nobody has heard of any more gives back what it had booked.
  const lost = talk(0, {
    status: "open",
    error: JSON.stringify({
      v: 2,
      engine: "direct",
      usd: CUSTOMER_DAILY_USD,
      until: Date.now() - 1,
    }),
  });
  assert.equal(await ready([lost]), true);
  // Two at the same moment for the last place: not both.
  const admin = fakeDb({ access, rows: [talk(CUSTOMER_DAILY_USD - 0.13)], slow: 2 });
  const both = await Promise.all([startCall({ admin }), startCall({ admin })]);
  assert.ok(both.filter((s) => s.res.status === 200).length <= 1);
  for (const s of both) await s.res.body?.cancel().catch(() => undefined);
});

test("a talk is named in the list of what the AI did, one that never began is not in it", () => {
  const src = read("src/lib/ai/decisions.ts");
  assert.match(src, /voice_call: "Talk with your Companion"/);
  assert.match(src, /\.or\("intent\.not\.in\.\(voice_call,live_voice\),latency_ms\.gt\.0"\)/);
});

test("the start does not queue: five steps one after the other, not a dozen", async () => {
  // No clock: everything that has been asked is answered together, and the rounds are counted.
  const count = async (setup) => {
    let asked = [];
    let rounds = 0;
    const gate = () => new Promise((r) => asked.push(r));
    const admin = fakeDb({ gate, ...setup });
    let done = null;
    void startCall({
      admin,
      call: B,
      hold: true,
      entered: gate().then(() => true),
    }).then((s) => (done = s));
    while (!done) {
      // Until nothing new is asked: a sum that is being worked out may take a moment.
      for (let seen = -1; !done && (seen !== asked.length || !seen); ) {
        seen = asked.length;
        await new Promise((r) => setTimeout(r, 15));
      }
      if (done) break;
      rounds++;
      const all = asked;
      asked = [];
      for (const answer of all) answer();
    }
    // What goes on in the background is let go too.
    const rest = setInterval(() => asked.splice(0).forEach((r) => r()), 1);
    const end = async (body) => {
      await body.cancel();
      await new Promise((r) => setTimeout(r, 100)); // its last answers
      clearInterval(rest);
    };
    return { s: done, rounds, end };
  };
  // Who it is (and everything that is only read), the booking, a look at it, the voice service, its name saved.
  const usual = await count({});
  assert.deepEqual([usual.s.res.status, usual.rounds], [200, 5]);
  const reader = usual.s.res.body.getReader();
  const first = JSON.parse(new TextDecoder().decode((await reader.read()).value));
  assert.equal(first.t, "answer");
  assert.deepEqual(Object.keys(first.ms).sort(), [
    ...["answer", "booked", "consent", "prompt", "user", "voice"],
  ]);
  await usual.end(reader);
  const open = {
    ...block(0, 60, 0.12),
    id: A,
    status: "open",
    error: JSON.stringify({ v: 2, engine: "direct", usd: 0.12, until: Date.now() + 100_000 }),
  };
  const before = await count({ rows: [open] });
  assert.equal(before.s.res.status, 200);
  assert.ok(before.rounds <= 8, `${before.rounds}, with a talk that was never closed`);
  await before.end(before.s.res.body);
});

test("prepared at the same time, but nothing is written or sent for an account that is not let in", async () => {
  for (const [name, setup, status] of [
    ["the token is not real, or no tester's", { entered: Promise.resolve(false) }, 401],
    ["the check fails", { entered: { then: async (_ok, no) => no() } }, 503],
    ["no AI permission", { entered: Promise.resolve(true), consent: {} }, 403],
  ]) {
    const s = await startCall({ call: A, slow: 5, ...setup });
    assert.equal(s.res.status, status, name);
    await new Promise((r) => setTimeout(r, 60));
    assert.deepEqual([s.engine.length, s.admin.inserted.length], [0, 0], name);
  }
});

test("ended while the voice service was still answering: the call does not go on", async () => {
  const admin = fakeDb({ slow: 10 });
  const starting = startCall({ admin, call: A, hold: true, engineMs: 150 });
  await new Promise((r) => setTimeout(r, 90));
  await startCall({ admin, report: { call: A, engine: "direct", idle: true } });
  const s = await starting;
  if (s.res.ok) assert.match(await s.res.text(), /"t":"end","reason":"elsewhere"/);
  assert.deepEqual([...admin.provider.values()], ["ended"]);
  assert.equal(admin.rows.filter((r) => r.status === "open").length, 0);
});

test("too many starts in a minute: refused, the running talk goes on, and the voice service is not asked", async () => {
  let n = 1;
  const admin = fakeDb({ slow: 5, hits: () => n });
  const one = await startCall({ admin, call: A, hold: true });
  assert.equal(one.res.status, 200);
  n = 99;
  const two = await startCall({ admin, call: B, hold: true });
  assert.deepEqual([two.res.status, two.engine.length], [429, 0]);
  assert.deepEqual([...admin.provider.values()], ["running"]);
  assert.equal(admin.rows.find((r) => r.id === A).status, "open");
  await one.res.body.cancel();
  const alone = await startCall({ call: B, slow: 5, hits: () => 99 });
  assert.deepEqual([alone.res.status, alone.engine.length], [429, 0]);
  assert.equal(alone.admin.rows.filter((r) => r.status === "open").length, 0, "no row stays open");
});

test("the second connection of a talk wins, however late the first one books", async () => {
  const admin = fakeDb({});
  const second = await startCall({ admin, call: B, after: A, hold: true });
  assert.equal(second.res.status, 200);
  const late = await startCall({ admin, call: A, hold: true });
  assert.deepEqual([late.res.status, late.engine.length], [409, 0]);
  assert.equal(admin.rows.find((r) => r.id === B).status, "open");
  await second.res.body.cancel();

  // And when the first one has just booked: the second one ends it, although it is the newer row.
  const both = fakeDb({ rows: [] });
  const one = await startCall({ admin: both, call: A, hold: true });
  both.rows[0].created_at = new Date(Date.now() + 5000).toISOString();
  const two = await startCall({ admin: both, call: B, after: A, hold: true });
  assert.deepEqual([one.res.status, two.res.status], [200, 200]);
  assert.deepEqual([...both.provider.values()], ["ended", "running"]);
  await two.res.body.cancel();
});

test("a token that does not look like ours: nothing is read before the real check", async () => {
  let reads = 0;
  const db = fakeDb({});
  const admin = {
    ...db,
    from: (t) => (reads++, db.from(t)),
    rpc: (...a) => (reads++, db.rpc(...a)),
  };
  const s = await startCall({ admin, call: A, ahead: false, entered: Promise.resolve(false) });
  assert.equal(s.res.ok, false);
  assert.equal(reads, 0);
});

test("a report that comes twice is kept once", async () => {
  const seen = [];
  const { saveCheckResult } = makeLoader(
    { "@/lib/ai/prompts.server": {}, "@/lib/api/keep-alive.server": {}, "./engines.server": {} },
    { Response, console },
  )("src/lib/live/voice-check.server.ts");
  const admin = {
    from: () => ({
      insert: async (r) => {
        if (seen.some((x) => x.id === r.id)) return { error: { code: "23505" } };
        seen.push(r);
        return { error: null };
      },
    }),
  };
  const send = (body) =>
    saveCheckResult({ text: async () => JSON.stringify(body) }, USER, admin).then((r) => r.status);
  const report = { call: A, row: B, connectMs: 900 };
  assert.deepEqual([await send(report), await send(report)], [200, 200]);
  assert.deepEqual(
    [seen.length, seen[0].id, seen[0].error],
    [1, B, JSON.stringify({ call: A, connectMs: 900 })],
  );
  assert.deepEqual([await send({ connectMs: 1 }), await send({ said: "I am tired" })], [200, 400]);
});

test("the page has its answer before the control connection is open; without control the call is hung up", async () => {
  const service = (
    open,
    {
      hangups = [],
      make = async () => {},
      body = async () => "v=0 answer",
      location = "/v1/realtime/calls/rtc_1",
      status = 201,
    } = {},
  ) => {
    const asked = [];
    const on = {};
    const ws = {
      sent: [],
      shut: 0,
      accept() {},
      send: (d) => ws.sent.push(JSON.parse(d)),
      close: () => ws.shut++,
      addEventListener: (n, f) => (on[n] = f),
    };
    const { connectRealtime } = makeLoader(
      {},
      {
        AbortSignal,
        AbortController,
        setTimeout: (f, ms) => setTimeout(f, ms / 100), // the waits between the attempts
        clearTimeout,
        FormData,
        WebSocketPair: class {},
        console: { error() {} },
        process: { env: {} },
        fetch: async (url, init) => {
          const what = /hangup$/.test(url) ? "hangup" : /call_id/.test(url) ? "control" : "call";
          asked.push(what);
          if (what === "control") return open(ws);
          if (what === "hangup") {
            const status = hangups.shift() ?? 200;
            if (!status) throw new Error("no network");
            return { ok: status < 300, status };
          }
          await make(init.signal);
          return {
            ok: status < 300,
            status,
            text: body,
            headers: new Headers(location ? { location } : {}),
          };
        },
      },
    )("src/lib/live/realtime-control.server.ts");
    const input = [{ role: "user", content: "Hello" }];
    return {
      ws,
      on,
      asked,
      start: (signal) => connectRealtime({ sdp: "v=0", input, instructions: "x", signal }),
    };
  };
  const events = async (c) => {
    const all = [];
    for await (const e of c) all.push(e.type);
    return all;
  };
  const turn = () => new Promise((r) => setTimeout(r, 5));

  let ready;
  const good = service(
    (ws) => new Promise((r) => (ready = () => r({ status: 101, webSocket: ws }))),
  );
  const c = await good.start();
  assert.equal(c.created.transport.sdp, "v=0 answer");
  const first = c[Symbol.asyncIterator]().next();
  let started = false;
  void first.then(() => (started = true));
  await turn();
  assert.equal(started, false, "not ready before the server has the call in hand");
  ready();
  assert.equal((await first).value.type, "session.started");
  assert.equal(good.ws.sent[0].item.content[0].text, "Hello", "it knows what was said before");
  await c.close();
  assert.deepEqual([good.asked, good.ws.shut], [["call", "control", "hangup"], 1]);

  const bad = service(async () => ({ status: 500 }));
  assert.deepEqual(await events(await bad.start()), [], "it ends, and was never ready");
  assert.deepEqual(bad.asked, ["call", "control", "hangup"]);

  const broken = service(async (ws) => {
    ws.send = () => {
      throw new Error("closed");
    };
    return { status: 101, webSocket: ws };
  });
  assert.deepEqual(await events(await broken.start()), []);
  assert.deepEqual(broken.asked, ["call", "control", "hangup"]);

  const early = service(
    (ws) => new Promise((r) => (ready = () => r({ status: 101, webSocket: ws }))),
  );
  const e = await early.start();
  await e.close();
  ready();
  await turn();
  assert.deepEqual([early.asked.at(-1), early.ws.shut, early.ws.sent.length], ["hangup", 1, 0]);

  // The control connection is lost while the sound goes on: the call is hung up, once, and tried again
  // when that does not arrive.
  const at = async (ws) => ({ status: 101, webSocket: ws });
  for (const [how, hangups, tries] of [
    ["close", [], 1],
    ["error", [0, 503], 3],
    ["close", [404], 1],
    ["close", [0, 0, 0, 0], 3],
  ]) {
    const lost = service(at, { hangups });
    const c = await lost.start();
    await turn();
    lost.on[how]({});
    assert.deepEqual(await events(c), ["session.started"]);
    await c.close();
    await c.close();
    assert.deepEqual(lost.asked, ["call", "control", ...Array(tries).fill("hangup")]);
  }

  // Given up while the call was being made: what the service has made all the same is hung up, and there is
  // no second attempt.
  const stop = new AbortController();
  let made;
  const slow = service(at, { make: () => new Promise((r) => (made = r)) });
  const starting = slow.start(stop.signal);
  await turn();
  stop.abort();
  made();
  await assert.rejects(starting, (e) => e.code === "cancelled");
  assert.deepEqual(slow.asked, ["call", "hangup"]);
  // It never answers: it is waited for only for a moment.
  const never = service(at, {
    make: (signal) =>
      new Promise((_, no) => signal.addEventListener("abort", () => no(new Error()))),
  });
  const gone = new AbortController();
  const waiting = never.start(gone.signal);
  await turn();
  gone.abort();
  await assert.rejects(waiting, (e) => e.code === "cancelled");
  await assert.rejects(never.start(gone.signal), (e) => e.code === "cancelled");
  assert.deepEqual(never.asked, ["call"], "nothing is asked after the cancel");

  // The service has made the call and named it, and its answer is lost on the way.
  const lostBody = async () => {
    throw new Error("terminated");
  };
  const failure = async (o, signal) => {
    const x = service(at, o);
    const e = await x.start(signal).then(
      () => assert.fail(),
      (e) => e,
    );
    return [e.code, e.ran, x.asked];
  };
  const hung = ["call", "hangup"];
  assert.deepEqual(await failure({ body: lostBody }), ["answer_lost", "ended", hung]);
  assert.deepEqual(await failure({ body: async () => "" }), ["answer_lost", "ended", hung]);
  const before = new AbortController();
  assert.deepEqual(
    await failure({ make: async () => before.abort(), body: lostBody }, before.signal),
    ["cancelled", "ended", hung],
  );
  assert.deepEqual(await failure({ body: lostBody, hangups: [0, 0, 0] }), [
    ...["answer_lost", "unknown"],
    [...hung, "hangup", "hangup"],
  ]);
  // It names no call, or nothing comes back: nobody knows what there is.
  assert.deepEqual(await failure({ location: null }), ["no_call_id", "unknown", ["call"]]);
  assert.deepEqual(await failure({ location: "/calls/x" }), ["no_call_id", "unknown", ["call"]]);
  assert.deepEqual(await failure({ make: lostBody }), ["network_error", "unknown", ["call"]]);
  for (const [status, ran] of [
    [401, "no"],
    [429, "no"],
    [500, "unknown"],
    [502, "unknown"],
    [503, "unknown"],
    [504, "unknown"],
  ])
    assert.equal((await failure({ status }))[1], ran, `${status}`);
});

const MEMORIES = [
  { id: "m1", content: "Works nights", category: "schedule", pinned: true, importance: 5 },
].map((m) => ({ ...m, confidence: 1, use_count: 0, updated_at: new Date().toISOString() }));

test("nothing at all is written for an account that is not let in, also when it has memories", async () => {
  for (const [name, setup] of [
    ["rejected", { entered: Promise.resolve(false) }],
    ["rejected late", { entered: new Promise((r) => setTimeout(() => r(false), 80)) }],
    ["no AI permission", { entered: Promise.resolve(true), consent: {} }],
  ]) {
    const s = await startCall({ call: A, memories: MEMORIES, slow: 2, ...setup });
    assert.equal(s.res.ok, false, name);
    await new Promise((r) => setTimeout(r, 120));
    assert.deepEqual([s.admin.writes, s.engine.length], [[], 0], name);
  }
  // The same fixture, let in: the memories are used, and marked so once the talk has begun.
  const s = await startCall({ call: A, memories: MEMORIES, hold: true });
  assert.equal(s.res.status, 200);
  await new Promise((r) => setTimeout(r, 30));
  assert.match(s.engine[0].instructions, /Works nights/);
  const { writes } = s.admin;
  assert.ok(writes.includes("update ai_memory"));
  assert.ok(writes.indexOf("insert ai_log") < writes.indexOf("update ai_memory"));
  await s.res.body.cancel();
});

test("the voice service is asked only when the call is really booked and the limit is known", async () => {
  const slowly = (what, ms) => new Promise((r) => setTimeout(() => r(what), ms));
  let late = 0;
  for (const [name, setup, status] of [
    ["the booking is rejected, late", { inserts: () => false, slow: 20 }, 503],
    [
      "the last place is taken between looking and booking",
      { saves: () => true, slow: 5, race: true },
      429,
    ],
    ["the counter of starts fails", { hits: () => Promise.reject(new Error("down")) }, 503],
    ["the counter answers nonsense", { hits: () => null, nonsense: true }, 503],
  ]) {
    const { race, nonsense, ...db } = setup;
    if (nonsense) db.hits = () => "?";
    const admin = fakeDb(db);
    // Healthy when it is looked at; somebody else books the rest of the money in the meantime.
    if (race) slowly(null, 8).then(() => admin.rows.push(check(0.95)));
    const s = await startCall({ admin, call: A });
    assert.equal(s.res.status, status, name);
    assert.equal(s.engine.length, 0, name);
    assert.equal(admin.rows.filter((r) => r.status === "open").length, 0, name);
    late++;
  }
  assert.equal(late, 4);
});

test("the page has no answer before the row knows the call: when that cannot be saved, the call is hung up", async () => {
  const admin = fakeDb({ saves: (c) => !/"pid"/.test(c.error ?? "") });
  const s = await startCall({ admin, call: A, hold: true });
  assert.equal(s.res.status, 503);
  assert.doesNotMatch(await s.res.text(), /v=0/);
  assert.deepEqual([...admin.provider.values()], ["ended"]);
  assert.equal(admin.rows.filter((r) => r.status === "open").length, 0);
});

test("nothing is counted only when the service has certainly made no call", async () => {
  const fail = (code, ran, httpStatus = null) =>
    Object.assign(new Error(), { code, ran, httpStatus });
  for (const [name, refuse, usd] of [
    ["refused", fail("insufficient_quota", "no", 429), 0],
    ["made and hung up", fail("answer_lost", "ended"), 0.03],
    ["cancelled, made and hung up", fail("cancelled", "ended"), 0.03],
    ["cancelled, and nobody knows", fail("cancelled", "unknown"), 0.12],
    ["no answer", fail("network_error", "unknown"), 0.12],
    ["a call without a name", fail("no_call_id", "unknown", 201), 0.12],
  ]) {
    const s = await startCall({ call: A, refuse });
    assert.equal(s.res.status, 502, name);
    assert.equal((await s.res.json()).retryable, usd < 0.12, name);
    assert.equal(facts(s.admin.rows[0]).usd, usd, name);
    assert.deepEqual([s.admin.rows[0].status, s.admin.rows[0].latency_ms], ["ok", 0], name);
  }
  // The page has closed the row in the meantime, with a guess: it is corrected when it was too low.
  const admin = fakeDb({ slow: 5 });
  let go;
  const starting = startCall({
    admin,
    call: A,
    until: new Promise((r) => (go = r)),
    refuse: fail("network_error", "unknown"),
  });
  while (!admin.provider?.asked) await new Promise((r) => setTimeout(r, 1));
  await startCall({ admin, report: { call: A, engine: "direct", idle: true } });
  assert.equal(facts(admin.rows[0]).usd, 0.03);
  go();
  await starting;
  assert.equal(facts(admin.rows[0]).usd, 0.12);
  // Accepted, and the page had closed the row before: when the hang-up is not certain, the same.
  const gone = fakeDb({ slow: 5 });
  let accept;
  const asked = startCall({
    admin: gone,
    call: A,
    hold: true,
    sure: false,
    until: new Promise((r) => (accept = r)),
  });
  while (!gone.provider?.asked) await new Promise((r) => setTimeout(r, 1));
  await startCall({ admin: gone, report: { call: A, engine: "direct", idle: true } });
  accept();
  assert.equal((await asked).res.status, 409);
  for (let i = 0; i < 200 && facts(gone.rows[0]).usd !== 0.12; i++)
    await new Promise((r) => setTimeout(r, 5));
  assert.equal(facts(gone.rows[0]).usd, 0.12);
  // Its name could not be saved: hung up, and counted.
  const unsaved = fakeDb({ saves: (c) => !/"pid"/.test(c.error ?? "") });
  await startCall({ admin: unsaved, call: A, hold: true });
  while (unsaved.rows[0].status === "open") await new Promise((r) => setTimeout(r, 5));
  assert.ok(facts(unsaved.rows[0]).usd > 0);
});

test("the page goes away before the voice service is asked, or while it answers: no call stays", async () => {
  for (const ms of [0, 60]) {
    const stop = new AbortController();
    const admin = fakeDb({ slow: 10 });
    const starting = startCall({ admin, call: A, hold: true, engineMs: 60, signal: stop.signal });
    if (ms) while (!admin.provider?.asked) await new Promise((r) => setTimeout(r, 1));
    stop.abort();
    const s = await starting;
    await s.res.body?.cancel().catch(() => undefined);
    await new Promise((r) => setTimeout(r, 150));
    assert.ok([...admin.provider.values()].every((x) => x === "ended"));
    assert.equal(admin.rows.filter((r) => r.status === "open").length, 0);
    if (!ms) assert.equal(s.engine.length, 0);
  }
});
