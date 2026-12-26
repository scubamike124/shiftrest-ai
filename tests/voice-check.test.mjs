// The voice check: what it does next, what it may cost, what it may store, who may use it.
import assert from "node:assert/strict";
import test from "node:test";
import { makeLoader, read, USER } from "./_ai-route-harness.mjs";

const plan = makeLoader()("src/lib/live/voice-check-plan.ts");
const good = { firstSoundMs: 1200, heardMs: 2500, chars: 40, playing: true, complete: true };
const talk = (stage, engine, mode, turn = {}, extra = {}) => ({
  stage,
  engine,
  mode,
  refused: null,
  connectMs: 900,
  end: "finished",
  turns: [
    { ...good, ...turn },
    { ...good, ...turn },
  ],
  expected: 2,
  ...extra,
});
const begun = [talk(1, "gateway", "handsfree"), talk(1, "direct", "handsfree")];
const price = { gateway: 0.05, direct: 0.02 };
const run = (results, make, usd = price) => {
  const all = [...results];
  for (let i = 0; i < 100; i++) {
    const s = plan.nextStep(all, usd);
    if (s.done) return { ...s, all };
    all.push(make(s, all));
  }
  throw new Error("never ends");
};

test("both engines once, then ten and ten with the cheaper one", () => {
  const r = run([], (s) => talk(s.stage, s.engine, s.mode));
  assert.deepEqual([r.done, r.engine, r.all.length], ["passed", "direct", 22]);
  assert.deepEqual(
    r.all.slice(0, 2).map((x) => x.engine),
    ["gateway", "direct"],
  );
  for (const mode of ["handsfree", "tap"])
    assert.equal(r.all.filter((x) => x.stage === 2 && x.mode === mode).length, 10);
});

test("an engine that was refused is not used; with none left the check ends as failed", () => {
  const no = (e) => ({ ...talk(1, e, "handsfree"), refused: "refused:403:x", turns: [] });
  assert.equal(plan.nextStep([no("gateway"), no("gateway"), begun[1]], price).engine, "direct");
  assert.deepEqual(
    { ...plan.nextStep([no("gateway"), no("gateway"), no("direct"), no("direct")], price) },
    { done: "failed", engine: null },
  );
});

test("one hiccup does not remove an engine: it gets a second first try, and no third", () => {
  const no = (e) => ({ ...talk(1, e, "handsfree"), refused: "refused:503:busy", turns: [] });
  const next = plan.nextStep([no("gateway")], price);
  assert.deepEqual([next.stage, next.engine], [1, "gateway"]);
  assert.equal(plan.nextStep([no("gateway"), no("gateway")], price).engine, "direct");
  const r = run([no("gateway"), begun[0], begun[1]], (s) => talk(2, s.engine, s.mode));
  assert.deepEqual([r.done, r.all.length], ["passed", 23]);
});

test("times below zero are faults and never make the median faster; an answer the service cut is a failure", () => {
  const turns = [-700, 2000, 2400].map((firstSoundMs) => ({ ...good, firstSoundMs }));
  assert.deepEqual([...plan.soundTimes([{ ...begun[0], turns }])], [2000, 2400]);
  assert.equal(plan.passed({ ...begun[0], cut: 0 }), true);
  assert.equal(plan.passed({ ...begun[0], cut: null }), true);
  assert.equal(plan.passed({ ...begun[0], cut: 1 }), false);
});

test("the first sound is the time of the sound, also when the text comes half a second later; noise is not an answer", () => {
  const { HeardAnswer } = makeLoader({ "./live-client": {}, "./steady-stream": {} })(
    "src/lib/live/voice-check-run.ts",
  );
  const play = (loudAt, textAt, until = 6000) => {
    const h = new HeardAnswer();
    for (let t = 0; t <= until; t += 25)
      h.push(
        t,
        loudAt.some(([a, b]) => t >= a && t < b),
        textAt !== null && t >= textAt,
        true,
      );
    return [h.firstAt, h.heardMs, h.playing];
  };
  assert.deepEqual(play([[1200, 3400]], 1700), [1200, 2200, true]);
  assert.deepEqual(play([[1200, 3400]], 1200), [1200, 2200, true]);
  assert.deepEqual(play([[1200, 3400]], 1000), [1200, 2200, true], "text first");
  assert.deepEqual(
    play(
      [
        [1200, 1800],
        [2300, 3000],
      ],
      2000,
    ),
    [1200, 1300, true],
    "a pause in the answer",
  );
  assert.deepEqual(
    play(
      [
        [300, 400],
        [2000, 4000],
      ],
      2500,
    ),
    [2000, 2000, true],
    "a click, then the answer",
  );
  assert.deepEqual(play([[300, 400]], null), [null, 0, false]);
  assert.deepEqual(play([[1000, 3000]], null, 2500), [null, 0, false], "sound without any text");
});

test("the page says in words why an engine could not start: key missing, or refused with the service's code", () => {
  const no = (e, refused) => ({ ...talk(1, e, "handsfree"), refused, turns: [], cut: null });
  assert.deepEqual([...plan.report([])], []);
  assert.deepEqual(
    [
      ...plan.report([
        no("gateway", "key_not_set"),
        no("direct", "refused:429:insufficient_quota"),
      ]),
    ],
    [
      "GPT-Live through Lovable: could not start. The key LOVABLE_API_KEY is not set on the server.",
      "GPT-Realtime mini at OpenAI: could not start. The service refused the call (429:insufficient_quota).",
    ],
  );
  assert.deepEqual(
    [...plan.report([no("gateway", "refused:503:busy"), begun[0], { ...begun[1], cut: null }])],
    [
      "GPT-Live through Lovable: 1 of 2 conversations good, typical wait 1.2 s.",
      "GPT-Realtime mini at OpenAI: 1 of 1 conversations good, typical wait 1.2 s, 1 without the service's own report.",
    ],
  );
});

test("two failures, or five slow conversations, hand over to the other engine", () => {
  const silent = run(begun, (s) =>
    talk(2, s.engine, s.mode, s.engine === "direct" ? { firstSoundMs: null } : {}),
  );
  assert.equal(silent.all.filter((r) => r.stage === 2 && r.engine === "direct").length, 2);
  assert.deepEqual([silent.done, silent.engine], ["passed", "gateway"]);
  const slow = run(begun, (s) =>
    talk(2, s.engine, s.mode, s.engine === "direct" ? { firstSoundMs: 3400 } : {}),
  );
  assert.equal(slow.all.filter((r) => r.stage === 2 && r.engine === "direct").length, 5);
  const both = run(begun, (s) => talk(2, s.engine, s.mode, { complete: false }));
  assert.deepEqual([both.done, both.engine], ["failed", null]);
});

test("one failure in twenty is not a pass", () => {
  let n = 0;
  const r = run(begun, (s) => talk(2, s.engine, s.mode, n++ === 7 ? { playing: false } : {}));
  assert.deepEqual([r.done, r.engine], ["failed", "direct"]);
});

// ── the server's side ─────────────────────────────────────────────────
function server({
  rows = [],
  connect,
  env = { OPENAI_API_KEY: "k", LOVABLE_API_KEY: "k" },
  readFails = false,
} = {}) {
  const table = rows.map((r, i) => ({ id: `old${i}`, ...r }));
  const touched = new Set();
  const admin = {
    from(name) {
      touched.add(name);
      const f = [];
      let change = null;
      const q = {
        select: () => q,
        limit: () => q,
        gt: (k, v) => (f.push((r) => r[k] > v), q),
        eq: (k, v) => (f.push((r) => r[k] === v), q),
        in: (k, v) => (f.push((r) => v.includes(r[k])), q),
        insert: async (r) => (table.push(r), { error: null }),
        update: (c) => ((change = c), q),
        then(res, rej) {
          const hit = table.filter((r) => f.every((g) => g(r)));
          if (change) hit.forEach((r) => Object.assign(r, change));
          return Promise.resolve(
            readFails && !change ? { data: null, error: {} } : { data: hit, error: null },
          ).then(res, rej);
        },
      };
      return q;
    },
  };
  const calls = [];
  const timers = [];
  const load = makeLoader(
    {
      "@/lib/ai/prompts.server": { PILOT_VOICE_SYSTEM: "voice" },
      "./engines.server": {
        connectEngine: async (e, o) => (calls.push({ engine: e, ...o }), connect(e, o)),
        engineKey: (e) => (e === "direct" ? env.OPENAI_API_KEY : env.LOVABLE_API_KEY) ?? null,
        engineModel: (e) => e,
        sha256: async (t) => `hash(${t.length})`,
        startError: (e) => ({ code: e.code, status: e.status ?? null, message: e.message }),
        pageStream: () => ({
          stream: new ReadableStream(),
          gone: new AbortController().signal,
          emit: () => true,
          close() {},
        }),
      },
    },
    {
      Response,
      ReadableStream,
      AbortController,
      console: { error() {}, info() {}, warn() {} },
      setInterval: () => 0,
      clearInterval() {},
      setTimeout: (fn, ms) => (ms > 1000 ? timers.push({ fn, ms }) : setTimeout(fn, ms)),
      clearTimeout: (h) => timers[h - 1] && (timers[h - 1].off = true),
      process: { env },
    },
  );
  return { mod: load("src/lib/live/voice-check.server.ts"), admin, table, calls, touched, timers };
}
const ask = (engine, more = {}) =>
  new Request("https://x/api/live-check", {
    method: "POST",
    body: JSON.stringify({ engine, sdp: "v=0\r\n", ...more }),
  });
const booked = (usd, engine = "direct", latency_ms = 20_000) => ({
  intent: "voice_check_call",
  latency_ms,
  error: JSON.stringify({ engine, usd }),
});
const control = (events) => () => ({
  created: { session: { id: "s" }, transport: { sdp: "v=0" } },
  send: async () => {},
  close: async () => {},
  async *[Symbol.asyncIterator]() {
    yield* events;
  },
});
const settled = () => new Promise((r) => setTimeout(r, 20));

test("one dollar in all: the call that could pass it is refused before a provider is asked", async () => {
  for (const [sum, status] of [
    [0.87, 200],
    [0.89, 429],
    [1.2, 429],
  ]) {
    const s = server({
      rows: [booked(sum / 2), { ...booked(sum / 2, "gateway"), user_id: "somebody else" }],
      connect: control([]),
    });
    const res = await s.mod.startCheckCall(ask("direct"), USER, s.admin);
    assert.equal(res.status, status, `after ${sum}`);
    assert.equal(s.calls.length, status === 200 ? 1 : 0);
    await settled();
  }
});

test("the testers' talks in the Companion count against the same dollar", async () => {
  const talk = { ...booked(0.89), intent: "live_voice" };
  const s = server({ rows: [talk], connect: control([]) });
  assert.equal((await s.mod.startCheckCall(ask("direct"), USER, s.admin)).status, 429);
  assert.equal(s.calls.length, 0);
});

test("a sum that cannot be read starts nothing", async () => {
  const s = server({ readFails: true, connect: control([]) });
  assert.equal((await s.mod.startCheckCall(ask("gateway"), USER, s.admin)).status, 503);
  const odd = server({
    rows: [{ intent: "voice_check_call", latency_ms: 1, error: '{"usd":"free"}' }],
    connect: control([]),
  });
  assert.equal((await odd.mod.startCheckCall(ask("gateway"), USER, odd.admin)).status, 503);
  assert.equal(s.calls.length + odd.calls.length, 0);
});

test("the real cost replaces the booked one: tokens for the direct engine, at least 15 seconds for the other", async () => {
  const usage = {
    status: "completed",
    input_token_details: {
      audio_tokens: 1000,
      text_tokens: 2000,
      cached_tokens_details: { audio_tokens: 400, text_tokens: 1000 },
    },
    output_token_details: { audio_tokens: 500, text_tokens: 100 },
  };
  const d = server({ connect: control([{ type: "session.started" }, { type: "usage", usage }]) });
  await d.mod.startCheckCall(ask("direct"), USER, d.admin);
  await settled();
  // 600*10 + 400*0.3 + 1000*0.6 + 1000*0.06 + 500*20 + 100*2.4 = 17,020 per million
  assert.equal(JSON.parse(d.table.at(-1).error).usd, 0.01702);
  const g = server({ connect: control([{ type: "session.started" }]) });
  await g.mod.startCheckCall(ask("gateway"), USER, g.admin);
  await settled();
  assert.equal(JSON.parse(g.table.at(-1).error).usd, 0.0125);
  // Rows carry no tokens: the account's AI allowance is untouched, and nothing else is read or written.
  for (const s of [d, g]) {
    assert.ok(s.table.every((r) => r.prompt_tokens === 0 && r.completion_tokens === 0));
    assert.deepEqual([...s.touched], ["ai_log"]);
  }
});

test("the highest amount stays booked when an answer's use of tokens is missing", async () => {
  const usage = {
    status: "completed",
    input_token_details: { audio_tokens: 10 },
    output_token_details: { audio_tokens: 10 },
  };
  const said = { type: "session.output_transcript.delta", delta: "Try a nap." };
  for (const [name, events] of Object.entries({
    "a report without tokens": [said, { type: "usage", usage: { status: "completed" } }],
    "one of two reports without tokens": [
      { type: "usage", usage },
      { type: "usage", usage: { status: "completed" } },
    ],
    "ended during an answer": [{ type: "usage", usage }, said],
    "no report at all": [],
  })) {
    const s = server({ connect: control([{ type: "session.started" }, ...events]) });
    await s.mod.startCheckCall(ask("direct"), USER, s.admin);
    await settled();
    assert.equal(JSON.parse(s.table.at(-1).error).usd, s.mod.maxCallUsd("direct"), name);
  }
});

test("every call is closed 70 seconds after it was asked for, also one that never begins", async () => {
  for (const engine of ["gateway", "direct"]) {
    let closed = 0;
    let stop;
    const s = server({
      connect: () => ({
        created: { session: { id: "s" }, transport: { sdp: "v=0" } },
        send: async () => {},
        close: async () => (closed++, stop()),
        async *[Symbol.asyncIterator]() {
          await new Promise((r) => (stop = r)); // no session.started, no end
        },
      }),
    });
    await s.mod.startCheckCall(ask(engine), USER, s.admin);
    const hard = s.timers.find((t) => !t.off);
    assert.ok(hard.ms > 69_000 && hard.ms <= 70_000);
    hard.fn();
    await settled();
    assert.ok(closed >= 1); // by the timer, and at the end; the provider is told once (live-call.test.mjs)
    assert.ok(JSON.parse(s.table.at(-1).error).usd > 0);
  }
  // Booked for longer than the timer and the 15 seconds the gateway may take to close.
  const { maxCallUsd, gatewayUsd } = server().mod;
  assert.ok(maxCallUsd("gateway") >= gatewayUsd(70 + 15));
});

test("a voice service that accepts too late: refused, the highest stays booked, the late call is ended", async () => {
  let accept;
  let closed = 0;
  const s = server({ connect: () => new Promise((r) => (accept = r)) });
  const asked = s.mod.startCheckCall(ask("gateway"), USER, s.admin);
  while (!s.timers.length) await settled();
  s.timers[0].fn();
  assert.equal((await (await asked).json()).provider.code, "connect_timeout");
  assert.equal(JSON.parse(s.table.at(-1).error).usd, s.mod.maxCallUsd("gateway"));
  accept({ close: async () => closed++ });
  await settled();
  assert.equal(closed, 1);
});

test("the page can ask how many answers of its call were cut, once the call is settled", async () => {
  const row = (error) => ({ id: "c1", intent: "voice_check_call", error: JSON.stringify(error) });
  const ask = async (error) => {
    const s = server({ rows: [row(error)] });
    s.table[0].id = "c1";
    return (await s.mod.callState(s.admin, "c1")).json();
  };
  assert.deepEqual(await ask({ engine: "direct", usd: 0.12 }), {});
  assert.deepEqual(await ask({ engine: "direct", usd: 0.01, cut: 1 }), { cut: 1 });
  assert.deepEqual(await ask({ engine: "gateway", usd: 0.01, cut: 0 }), { cut: null });
});

test("recorded microphones and silence never stop sending (Safari), and stay out of the activity list", () => {
  for (const f of [
    "src/lib/live/voice-check-run.ts",
    "src/routes/_authenticated/lab.pilot-realtime.tsx",
  ])
    assert.doesNotMatch(read(f), /createMediaStreamDestination/, f);
  const made = [];
  const node = (type) => ({
    type,
    stream: {},
    offset: { value: 1 },
    connect(to) {
      made.push([type, to.type]);
    },
    start() {
      made.push([type, "start"]);
    },
    stop() {},
    disconnect() {},
  });
  const s = makeLoader()("src/lib/live/steady-stream.ts").steadyStream({
    createMediaStreamDestination: () => node("out"),
    createConstantSource: () => node("zeros"),
  });
  assert.deepEqual(made, [
    ["zeros", "out"],
    ["zeros", "start"],
  ]);
  assert.equal(s.zeros.offset.value, 0);
  assert.match(read("src/lib/ai/decisions.ts"), /\.not\("intent", "like", "voice_check%"\)/);
});

test("a refusal by the provider costs nothing and is reported; an unclear failure stays booked", async () => {
  const no = server({
    connect: () => {
      throw Object.assign(new Error("Live is off"), { code: "permission_denied", status: 403 });
    },
  });
  const res = await no.mod.startCheckCall(ask("gateway"), USER, no.admin);
  assert.deepEqual((await res.json()).provider, {
    code: "permission_denied",
    status: 403,
  });
  assert.doesNotMatch(
    JSON.stringify(no.table),
    /Live is off/,
    "codes only, not the provider's text",
  );
  assert.equal(JSON.parse(no.table.at(-1).error).usd, 0);
  const lost = server({
    connect: () => {
      throw Object.assign(new Error("?"), { code: "timeout" });
    },
  });
  await lost.mod.startCheckCall(ask("gateway"), USER, lost.admin);
  assert.equal(JSON.parse(lost.table.at(-1).error).usd, lost.mod.maxCallUsd("gateway"));
  const loose = server({
    connect: () => {
      throw Object.assign(new Error("?"), { code: "control_refused", status: 403 });
    },
  });
  await loose.mod.startCheckCall(ask("direct"), USER, loose.admin);
  assert.equal(JSON.parse(loose.table.at(-1).error).usd, loose.mod.maxCallUsd("direct"));
  const none = server({ env: {}, connect: control([]) });
  assert.deepEqual(await (await none.mod.startCheckCall(ask("direct"), USER, none.admin)).json(), {
    code: "key_not_set",
  });
});

test("only numbers and codes are stored; anything that could be speech is refused", async () => {
  const s = server();
  const put = (b) =>
    s.mod.saveCheckResult(
      new Request("https://x", { method: "PUT", body: JSON.stringify(b) }),
      USER,
      s.admin,
    );
  assert.equal(
    (await put({ run: "ab12", ok: true, turns: [good], refused: null, engine: "direct" })).status,
    200,
  );
  for (const bad of [
    { text: "I slept five hours" },
    { turns: [{ reply: "Take a nap, now" }] },
    "x",
    null,
    { a: { b: { c: { d: { e: 1 } } } } },
  ])
    assert.equal((await put(bad)).status, 400, JSON.stringify(bad));
  assert.equal(s.table.length, 1);
});

test("testers and admins only, on every method, through the site's lab gate", () => {
  const src = read("src/routes/api/live-check.ts");
  assert.equal((src.match(/await enter\(request\)/g) ?? []).length, 3);
  assert.equal((src.match(/if \(!who\) return notFound\(\);/g) ?? []).length, 3);
  assert.match(src, /if \(await requireLabAccess\(request\)\) return null;/);
  const page = read("src/routes/_authenticated/lab.pilot-realtime.tsx");
  assert.doesNotMatch(
    page + read("src/lib/live/voice-check-run.ts"),
    /mediaDevices/,
    "no real microphone",
  );
  for (const f of [
    "src/routes/__root.tsx",
    "src/components/site/AppSidebar.tsx",
    "src/routes/profile.tsx",
  ])
    assert.doesNotMatch(read(f), /lab\/pilot-realtime/, "no page links to it");
});
