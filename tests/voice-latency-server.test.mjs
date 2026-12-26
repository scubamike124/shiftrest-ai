// Issue #108: server-side latency changes on the spoken-turn path. These run
// the real route handlers (Supabase and the providers replaced, no network).
// Not a phone test and not a live-gateway test: the gateway is a stub.
import assert from "node:assert/strict";
import test from "node:test";
import {
  coachBody,
  drain,
  fakeDb,
  jsonRequest,
  loadRoute,
  makeLoader,
  provider,
  read,
  settle,
  sttRequest,
  USER,
} from "./_ai-route-harness.mjs";

const bodyOf = (call) => JSON.parse(call.body);

// ---- reasoning_effort on spoken coach turns --------------------------------

test("a spoken coach turn asks the model to think briefly (reasoning_effort low)", async () => {
  const spy = provider();
  const h = loadRoute("ai", { db: fakeDb(), spy });
  const res = await h.post({ request: jsonRequest(coachBody()) });
  await drain(res);
  await settle();
  const b = bodyOf(spy.calls[0]);
  assert.equal(b.reasoning_effort, "low");
  assert.deepEqual(b.stream_options, { include_usage: true });
  assert.equal(b.max_tokens, 1200);
});

test("typed chat and 'tell me more' turns do not get the hint", async () => {
  for (const body of [coachBody("hi", { surface: "text" }), coachBody("hi", { expand: true })]) {
    const spy = provider();
    const h = loadRoute("ai", { db: fakeDb(), spy });
    await drain(await h.post({ request: jsonRequest(body) }));
    await settle();
    assert.equal("reasoning_effort" in bodyOf(spy.calls[0]), false);
  }
});

test("a gateway that rejects the optional fields still answers: one retry without them", async () => {
  const spy = provider({ statuses: [400, 200] });
  const h = loadRoute("ai", { db: fakeDb(), spy });
  const res = await h.post({ request: jsonRequest(coachBody()) });
  const text = await drain(res);
  await settle();
  assert.equal(res.status, 200);
  assert.match(text, /Nap at 3 pm\./);
  assert.equal(spy.calls.length, 2, "exactly one retry");
  assert.equal("reasoning_effort" in bodyOf(spy.calls[1]), false);
  assert.equal("stream_options" in bodyOf(spy.calls[1]), false);
});

/** A provider whose first calls fail with the given (status, body text), then answers normally. */
function scripted(errors) {
  const spy = provider();
  const queue = [...errors];
  return {
    calls: spy.calls,
    fetch: async (u, i) => {
      const e = queue.shift();
      if (!e) return spy.fetch(u, i);
      spy.calls.push({ url: String(u), body: String(i?.body ?? "") });
      return new Response(e.text, {
        status: e.status,
        headers: { "content-type": "application/json" },
      });
    },
  };
}

test("a 400 that NAMES reasoning_effort: the hint is not sent again", async () => {
  const spy = scripted([
    { status: 400, text: '{"error":{"message":"Unknown field reasoning_effort"}}' },
  ]);
  const h = loadRoute("ai", { db: fakeDb(), spy });
  await drain(await h.post({ request: jsonRequest(coachBody()) }));
  await settle();
  await drain(await h.post({ request: jsonRequest(coachBody()) }));
  await settle();
  assert.equal(spy.calls.length, 3, "2 for the first turn, 1 for the second");
  assert.equal("reasoning_effort" in bodyOf(spy.calls[2]), false);
  assert.deepEqual(bodyOf(spy.calls[2]).stream_options, { include_usage: true });
});

test("a 400 about stream_options (or anything else) does NOT switch the hint off", async () => {
  for (const text of [
    '{"error":{"message":"stream_options is not supported"}}',
    "",
    "Bad Request",
  ]) {
    const spy = scripted([{ status: 400, text }]);
    const h = loadRoute("ai", { db: fakeDb(), spy });
    await drain(await h.post({ request: jsonRequest(coachBody()) }));
    await settle();
    await drain(await h.post({ request: jsonRequest(coachBody()) }));
    await settle();
    assert.equal(spy.calls.length, 3);
    assert.equal(
      bodyOf(spy.calls[2]).reasoning_effort,
      "low",
      `still asked after: ${text || "(empty body)"}`,
    );
  }
});

test("the 'reasoning rejected' note is per model and expires after 10 minutes", async () => {
  let now = 1_000_000;
  const FakeDate = class extends Date {
    static now() {
      return now;
    }
  };
  const calls = [];
  const rejectFirst = { left: 1 };
  const fetch = async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push(body);
    if (rejectFirst.left > 0 && body.reasoning_effort) {
      rejectFirst.left--;
      return new Response('{"error":"reasoning_effort not supported"}', { status: 400 });
    }
    return new Response("data: [DONE]\n\n", {
      status: 200,
      headers: { "content-type": "text/event-stream" },
    });
  };
  const gw = makeLoader(
    {},
    {
      process: { env: { LOVABLE_API_KEY: "k" } },
      fetch,
      console,
      Date: FakeDate,
      Response,
      Promise,
      JSON,
      Error,
    },
  )("src/lib/ai/gateway.server.ts");
  const ask = (model) =>
    gw.chatStream({
      model,
      messages: [{ role: "user", content: "hi" }],
      maxTokens: 180,
      reasoningEffort: "low",
    });
  await ask("model-a"); // rejected, retried, remembered for model-a
  assert.equal(calls.length, 2);
  await ask("model-a");
  assert.equal("reasoning_effort" in calls[2], false, "model-a: not asked again");
  await ask("model-b");
  assert.equal(calls[3].reasoning_effort, "low", "another model is still asked");
  now += 9 * 60_000;
  await ask("model-a");
  assert.equal("reasoning_effort" in calls[4], false, "still remembered after 9 minutes");
  now += 2 * 60_000;
  await ask("model-a");
  assert.equal(calls[5].reasoning_effort, "low", "asked again after the note expired");
});

// ---- /api/tts: no second auth lookup, voice settings read alongside the checks

function ttsRequest() {
  return new Request("https://restpilotai.com/api/tts", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer user-token" },
    body: JSON.stringify({ text: "Good morning." }),
  });
}

test("/api/tts verifies the session once (requireUser) and reuses the id for the voice settings", async () => {
  let authLookups = 0;
  const db = fakeDb();
  for (const name of ["getUser", "getClaims"]) {
    const real = db.auth[name];
    db.auth[name] = async (t) => {
      authLookups++;
      return real(t);
    };
  }
  const reads = [];
  const from = db.from.bind(db);
  db.from = (table) => {
    const q = from(table);
    if (table === "user_prefs") {
      q.eq = (col, val) => {
        reads.push([col, val]);
        return q;
      };
    }
    return q;
  };
  const spy = provider();
  const h = loadRoute("tts", { db, spy });
  const res = await h.post({ request: ttsRequest() });
  assert.equal(res.status, 200);
  assert.equal(
    authLookups,
    0,
    "requireUser is the only session check (stubbed here): no second look-up",
  );
  assert.ok(
    reads.filter(([c, v]) => c === "user_id" && v === USER).length >= 2,
    "consent AND voice settings are read for the verified user id",
  );
});

test("/api/tts: a refused request (no consent) never reaches the provider", async () => {
  const spy = provider();
  const h = loadRoute("tts", { db: fakeDb({ consent: null }), spy });
  const res = await h.post({ request: ttsRequest() });
  assert.equal(res.status, 403);
  assert.deepEqual(spy.calls, []);
});

test("/api/tts: a failing voice settings read cannot break the reply (defaults are used)", async () => {
  const db = fakeDb();
  const from = db.from.bind(db);
  db.from = (table) => {
    const q = from(table);
    if (table === "user_prefs") {
      const select = q.select;
      q.select = (cols) => {
        if (/voice_id/.test(String(cols))) throw new Error("db down");
        return select.call(q, cols);
      };
    }
    return q;
  };
  const spy = provider();
  const h = loadRoute("tts", { db, spy });
  const res = await h.post({ request: ttsRequest() });
  assert.equal(res.status, 200);
  assert.equal(spy.calls.length, 1);
});

// ---- the gates: consent and rate limit run together, then budget, then the provider ----
// Behavioural: every call is traced with its start and end, with a delay on each so that
// anything run in parallel overlaps and anything run in series does not.

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function tracedDb(opts = {}) {
  const db = fakeDb(opts);
  const ev = [];
  const mark = (name, phase) => ev.push({ name, phase, at: performance.now() });
  const rpc = db.rpc.bind(db);
  db.rpc = async (name, ...rest) => {
    mark(name, "start");
    await sleep(15);
    const r = await rpc(name, ...rest);
    mark(name, "end");
    return r;
  };
  const from = db.from.bind(db);
  db.from = (table) => {
    const q = from(table);
    if (table !== "user_prefs") return q;
    const select = q.select;
    q.select = (cols) => {
      const kind = /consent_json/.test(String(cols))
        ? "consent"
        : /voice_id/.test(String(cols))
          ? "voice"
          : "prefs";
      const inner = select.call(q, cols);
      const orig = inner.maybeSingle.bind(inner);
      inner.maybeSingle = async () => {
        mark(kind, "start");
        await sleep(15);
        const r = await orig();
        mark(kind, "end");
        return r;
      };
      return inner;
    };
    return q;
  };
  return { db, ev };
}
const first = (ev, name, phase) => ev.find((e) => e.name === name && e.phase === phase);

const ROUTES = [
  ["ai", () => jsonRequest(coachBody())],
  ["stt", () => sttRequest()],
  ["tts", () => ttsRequest()],
];

for (const [file, makeReq] of ROUTES) {
  test(`${file}: consent and the rate limit run together; the budget starts only after both; then the provider`, async () => {
    const { db, ev } = tracedDb();
    const spy = provider();
    const calls = [];
    const wrapped = {
      calls: spy.calls,
      fetch: async (u, i) => (calls.push(performance.now()), spy.fetch(u, i)),
    };
    const h = loadRoute(file, { db, spy: wrapped });
    const res = await h.post({ request: makeReq() });
    await drain(res);
    await settle();
    assert.equal(res.status, 200);
    const consentStart = first(ev, "consent", "start").at;
    const consentEnd = first(ev, "consent", "end").at;
    const rateStart = first(ev, "rate_limit_hit", "start").at;
    const rateEnd = first(ev, "rate_limit_hit", "end").at;
    const budgetStart = first(ev, "reserve_ai_budget", "start").at;
    const budgetEnd = first(ev, "reserve_ai_budget", "end").at;
    assert.ok(rateStart < consentEnd, "the rate limit starts before consent has finished (overlap)");
    assert.ok(Math.abs(rateStart - consentStart) < 10, "both checks start together");
    assert.ok(
      budgetStart >= Math.max(consentEnd, rateEnd),
      "the budget reservation starts only after BOTH checks finished",
    );
    assert.ok(
      calls.length >= 1 && calls[0] >= budgetEnd,
      "the provider is called only after the budget gate",
    );
    // Measured saving: each gate takes ~15 ms here; run in series the two would take ~30 ms,
    // together they take ~15 ms, so about one gate's time (one database round trip) is saved.
    const serial = consentEnd - consentStart + (rateEnd - rateStart);
    const together = Math.max(consentEnd, rateEnd) - Math.min(consentStart, rateStart);
    assert.ok(serial - together >= 10, `overlap saved ${(serial - together).toFixed(0)} ms`);
  });
}

test("a refused request stops the chain: no budget reservation, no provider", async () => {
  for (const [file, makeReq] of ROUTES) {
    // no consent: the budget is never reserved, nothing reaches the provider
    let t = tracedDb({ consent: null });
    let spy = provider();
    let res = await loadRoute(file, { db: t.db, spy }).post({ request: makeReq() });
    assert.equal(res.status, 403, file);
    assert.deepEqual(spy.calls, [], file);
    assert.ok(
      !first(t.ev, "reserve_ai_budget", "start"),
      `${file}: no budget check after a consent refusal`,
    );
    assert.deepEqual(t.db.aiLog, [], `${file}: a consent refusal costs nothing`);
    // consent missing AND rate limited: the consent refusal is still the answer
    t = tracedDb({ consent: null, rateCount: 999 });
    spy = provider();
    res = await loadRoute(file, { db: t.db, spy }).post({ request: makeReq() });
    assert.equal(res.status, 403, `${file}: consent still wins over the rate limit`);
    assert.deepEqual(spy.calls, [], file);
    // rate limited: no budget check
    t = tracedDb({ rateCount: 999 });
    spy = provider();
    res = await loadRoute(file, { db: t.db, spy }).post({ request: makeReq() });
    assert.equal(res.status, 429, file);
    assert.deepEqual(spy.calls, [], file);
    assert.ok(
      !first(t.ev, "reserve_ai_budget", "start"),
      `${file}: no budget check after a rate limit`,
    );
    assert.deepEqual(t.db.aiLog, [], `${file}: a rate-limited request costs nothing`);
    // over budget: no provider
    t = tracedDb({ budgetOk: false });
    spy = provider();
    res = await loadRoute(file, { db: t.db, spy }).post({ request: makeReq() });
    assert.equal(res.status, 429, file);
    assert.deepEqual(spy.calls, [], file);
    assert.deepEqual(t.db.aiLog, [], `${file}: an over-budget request costs nothing`);
  }
});

test("the voice profile overlaps the budget check only after consent and rate limiting", async () => {
  for (const opts of [{}, { consent: null }, { rateCount: 999 }, { budgetOk: false }]) {
    const { db, ev } = tracedDb(opts);
    const spy = provider();
    const stubs = {
      "@/lib/ai/context.server": {
        loadAssistantProfile: async () => {
          ev.push({ name: "profile", phase: "start", at: performance.now() });
          return { language: "en-US", memoryEnabled: false };
        },
        buildSystemPrompt: async () => "system",
      },
    };
    const res = await loadRoute("ai", { db, spy, stubs }).post({ request: jsonRequest(coachBody()) });
    await drain(res);
    const starts = ev.filter((e) => e.name === "profile");
    if (opts.consent === null || opts.rateCount) {
      assert.equal(starts.length, 0);
    } else {
      assert.equal(starts.length, 1);
      assert.ok(starts[0].at >= first(ev, "rate_limit_hit", "end").at);
      assert.ok(starts[0].at < first(ev, "reserve_ai_budget", "end").at);
    }
    assert.equal(spy.calls.length, Object.keys(opts).length ? 0 : 1);
  }
});

test("/api/tts: a request refused for consent performs NO voice settings read", async () => {
  const { db, ev } = tracedDb({ consent: null });
  const res = await loadRoute("tts", { db, spy: provider() }).post({ request: ttsRequest() });
  assert.equal(res.status, 403);
  await sleep(40);
  assert.ok(
    !ev.some((e) => e.name === "voice"),
    "no user_prefs voice read before consent is confirmed",
  );
});

test("/api/tts: with consent, the voice settings are read while the rate-limit and budget checks run", async () => {
  const { db, ev } = tracedDb();
  const res = await loadRoute("tts", { db, spy: provider() }).post({ request: ttsRequest() });
  assert.equal(res.status, 200);
  const voiceStart = first(ev, "voice", "start").at;
  assert.ok(voiceStart >= first(ev, "consent", "end").at, "after consent");
  assert.ok(
    voiceStart < first(ev, "reserve_ai_budget", "end").at,
    "overlapping the checks, not after them",
  );
});

// ---- the system prompt is unchanged by running its reads together -----------

test("buildSystemPrompt runs its context reads together and keeps the block order", async () => {
  const order = [];
  const delay = (ms, v) => new Promise((r) => setTimeout(() => r(v), ms));
  const stubs = {
    "./memory-rank.server": {
      fetchRankedMemories: async () => {
        order.push("mem:start");
        await delay(30);
        order.push("mem:end");
        return [{ id: "m1", content: "Likes rain sounds", category: "preference", pinned: false }];
      },
    },
    "./guardrails": { SAFETY_AND_CARE: "SAFE" },
    "./patterns.server": {
      fetchActivePatterns: async () => {
        order.push("pat:start");
        await delay(30);
        order.push("pat:end");
        return [{ pattern_key: "sleep_debt_3d", severity: 4, signals_json: {} }];
      },
    },
    "./recommendations.server": {
      fetchFeedbackSummary: async () => [],
      fetchPreviousRecommendation: async () => null,
    },
    "@/lib/ai/prompts.server": {
      languageDirective: () => "",
      PILOT_VOICE_SYSTEM: "You are Pilot.",
    },
    "@/lib/ai/personal-signals.server": {
      fetchPersonalSignals: async () => {
        order.push("sig:start");
        await delay(30);
        order.push("sig:end");
        return ["Local time: 10:00"];
      },
      formatSignalsBlock: (lines) => `\n\nPERSONAL SIGNALS:\n${lines.join("\n")}`,
    },
  };
  const g = { console, setTimeout, Promise, Date, Math, JSON, Intl, URL };
  const mod = makeLoader(stubs, g)("src/lib/ai/context.server.ts");
  const t0 = Date.now();
  const prompt = await mod.buildSystemPrompt({
    admin: {},
    userId: USER,
    profile: { name: "Pilot", mode: "coach", memoryEnabled: true, language: "en-US", accent: null },
    intent: "coach",
    surface: "voice",
  });
  const took = Date.now() - t0;
  assert.ok(took < 80, `three 30 ms reads took ${took} ms: they ran one after another`);
  assert.deepEqual(order.slice(0, 3).sort(), ["mem:start", "pat:start", "sig:start"].sort());
  const memAt = prompt.indexOf("LONG-TERM MEMORY");
  const patAt = prompt.indexOf("Active issues you've noticed");
  const sigAt = prompt.indexOf("PERSONAL SIGNALS");
  assert.ok(
    memAt > 0 && memAt < patAt && patAt < sigAt,
    "memories, then patterns, then signals, as before",
  );
});

test("microphone fast model stays streamed and accounted for, with typed and expanded replies unchanged", async () => {
  for (const [extra, fast] of [
    [{microphone:true}, true], [{}, false], [{microphone:true, expand:true}, false],
    [{surface:"text", microphone:true}, false],
  ]) {
    const spy = provider();
    const db = fakeDb();
    const h = loadRoute("ai", {db, spy});
    const response = await h.post({request:jsonRequest(coachBody("Can I nap?",extra))});
    await drain(response);
    await settle();
    assert.equal(spy.calls.length,1);
    const body = bodyOf(spy.calls[0]);
    assert.equal(body.model, fast ? "google/gemini-3.1-flash-lite" : "google/gemini-3-flash-preview");
    assert.equal(body.stream,true);
    assert.equal(body.messages[0].content.includes("For spoken delivery"), fast);
    assert.equal(db.aiLog[0].model, body.model);
    assert.match(response.headers.get("server-timing"), /^prepare;dur=\d+, upstream;dur=\d+$/);
  }
});

test("bounded STT upload is parsed once and reports only numeric stage durations", async () => {
  for (const budgetOk of [true,false]) {
    const request = sttRequest();
    request.headers.set("content-length", "2400");
    const spy = provider();
    const h = loadRoute("stt", {db:fakeDb({budgetOk}),spy});
    const res = await h.post({request});
    assert.equal(res.status,budgetOk ? 200 : 429);
    assert.equal(spy.calls.length,budgetOk ? 1 : 0);
    if (budgetOk) assert.match(res.headers.get("server-timing"), /^prepare;dur=\d+, upstream;dur=\d+, usage;dur=\d+$/);
  }
});
