// 2026-12-26: the shared credits at the Lovable gateway ran out and speech input and output stopped for
// everybody. The gateway here answers 402 (or is gone); the same request must reach OpenAI directly, after
// the same checks and within one small sum a day for all accounts. Real route handlers, stand-in providers.
import assert from "node:assert/strict";
import test from "node:test";
import {
  coachBody,
  fakeDb,
  loadRoute,
  jsonRequest,
  read,
  settle,
  sttRequest,
  USER,
} from "./_ai-route-harness.mjs";

const ENV = { OPENAI_API_KEY: "openai-example" };

/** `rows`: what the fallback has cost in the last day; `readable: false`: it cannot be summed up. */
function ledger({ rows = [], readable = true, ...rest } = {}) {
  const db = fakeDb(rest);
  const from = db.from;
  db.from = (table) => {
    const q = from(table);
    if (table !== "ai_log") return q;
    let ask;
    const sel = new Proxy(
      {},
      {
        get: (_t, k) => {
          if (k === "then")
            return (ok) =>
              ok(
                readable
                  ? { data: rows.slice(ask[0], ask[1] + 1), error: null }
                  : { data: null, error: { message: "down" } },
              );
          return (...a) => (k === "range" && (ask = a), sel);
        },
      },
    );
    return new Proxy(q, { get: (t, k) => (k === "select" ? () => sel : t[k]) });
  };
  return db;
}
const booked = (db) => db.aiLog.filter((r) => r.intent === "ai_fallback");
const cost = (usd) => ({ error: JSON.stringify({ usd }) });

/** The gateway answers with `gateway` (a status, or "gone"); OpenAI with `openai`. */
function providers({ gateway = 402, openai = 200 } = {}) {
  const calls = [];
  const good = (url, init) =>
    /transcriptions/.test(url)
      ? Response.json({ text: "When should I nap?" })
      : new Response(new Uint8Array([0xff, 0xf3, 1, 2]), {
          headers: { "content-type": "audio/mpeg" },
        });
  return {
    calls,
    fetch: async (url, init) => {
      const direct = String(url).startsWith("https://api.openai.com/v1/");
      calls.push({ direct, url: String(url), init });
      const status = direct ? openai : gateway;
      if (status === "gone") throw new TypeError("fetch failed");
      if (status !== 200) return Response.json({ error: { message: "no" } }, { status });
      return good(String(url), init);
    },
  };
}
const ways = (spy) => spy.calls.map((c) => (c.direct ? "openai" : "gateway"));
const ROUTES = {
  tts: () => jsonRequest({ text: "Nap at three." }, "/api/tts"),
  stt: sttRequest,
};

for (const [route, request] of Object.entries(ROUTES))
  test(`${route}: the gateway has no credits, or is down: OpenAI answers directly, and the owner is told`, async () => {
    for (const gateway of [402, 401, 503, "gone"]) {
      const db = ledger();
      const spy = providers({ gateway });
      const h = loadRoute(route, { db, spy, env: ENV });
      const res = await h.post({ request: request() });
      assert.equal(res.status, 200, String(gateway));
      if (route === "stt") assert.equal((await res.json()).text, "When should I nap?");
      else assert.equal((await res.arrayBuffer()).byteLength, 4);
      await settle();
      assert.deepEqual(ways(spy), ["gateway", "openai"]);
      const { init } = spy.calls[1];
      assert.equal(init.headers.Authorization, "Bearer openai-example");
      const model = route === "stt" ? init.body.get("model") : JSON.parse(init.body).model;
      assert.match(model, /^gpt-4o-mini-(tts|transcribe)$/);
      assert.equal(
        h.alerts.some(
          (a) => a.message === (gateway === 402 ? "credits_exhausted" : "gateway_down"),
        ),
        true,
      );
      // The account pays from its allowance as always; the booking itself carries no tokens.
      assert.equal(booked(db).length, 1);
      assert.equal(booked(db)[0].user_id, USER);
      assert.equal(booked(db)[0].prompt_tokens, 0);
      assert.ok(JSON.parse(booked(db)[0].error).usd > 0);
      assert.ok(db.debited > 0);
      assert.doesNotMatch(
        JSON.stringify([db.aiLog, h.logs, h.alerts]),
        /openai-example|Nap at three/,
      );
    }
  });

test("after 'no credits' the next request does not wait for the gateway first", async () => {
  const spy = providers();
  const h = loadRoute("tts", { db: ledger(), spy, env: ENV });
  for (let i = 0; i < 3; i++) assert.equal((await h.post({ request: ROUTES.tts() })).status, 200);
  assert.deepEqual(ways(spy), ["gateway", "openai", "openai", "openai"]);
});

test("a gateway that is only busy, or that refuses the request itself, is not replaced", async () => {
  for (const gateway of [429, 400]) {
    const spy = providers({ gateway });
    const h = loadRoute("stt", { db: ledger(), spy, env: ENV });
    assert.notEqual((await h.post({ request: sttRequest() })).status, 200);
    assert.deepEqual(ways(spy), ["gateway"]);
  }
});

test("one sum a day for all accounts: when it is used up, or cannot be read, OpenAI is not asked", async () => {
  for (const [name, setup] of [
    ["used up", { rows: [cost(1.5), cost(0.5)] }],
    ["more than one page of rows", { rows: Array.from({ length: 1500 }, () => cost(0.0014)) }],
    ["cannot be read", { readable: false }],
    ["a row that is not a number", { rows: [cost("free")] }],
  ]) {
    const db = ledger(setup);
    const spy = providers();
    const h = loadRoute("tts", { db, spy, env: ENV });
    const res = await h.post({ request: ROUTES.tts() });
    assert.equal(res.status, 503, name);
    assert.deepEqual(ways(spy), ["gateway"], name);
    assert.equal(booked(db).length, 0, name);
  }
  const h = loadRoute("tts", { db: ledger({ rows: [cost(2)] }), spy: providers(), env: ENV });
  await h.post({ request: ROUTES.tts() });
  assert.ok(h.alerts.some((a) => a.message === "fallback_daily_limit_reached"));
});

test("the checks before it stay: no permission, no allowance, too many requests: nobody is asked", async () => {
  for (const refused of [{ consent: {} }, { budgetOk: false }, { rateCount: 999 }]) {
    const db = ledger(refused);
    const spy = providers();
    const h = loadRoute("tts", { db, spy, env: ENV });
    assert.notEqual((await h.post({ request: ROUTES.tts() })).status, 200);
    assert.deepEqual(ways(spy), []);
    assert.equal(booked(db).length, 0);
  }
});

test("without a key of our own, or when OpenAI fails too, the answer is the one of today", async () => {
  const none = providers();
  const a = loadRoute("tts", { db: ledger(), spy: none });
  assert.equal((await a.post({ request: ROUTES.tts() })).status, 503);
  assert.deepEqual(ways(none), ["gateway"]);
  const both = providers({ openai: 500 });
  const b = loadRoute("tts", { db: ledger(), spy: both, env: ENV });
  const res = await b.post({ request: ROUTES.tts() });
  assert.deepEqual([res.status, res.headers.get("x-tts-reason")], [503, "credits"]);
});

// ---- chat --------------------------------------------------------------------

const answer = (text) =>
  new Response(
    `data: ${JSON.stringify({ choices: [{ delta: { content: text }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`,
    { headers: { "content-type": "text/event-stream" } },
  );
/** The gateway fails; OpenAI writes. */
function writers({ gateway = 402 } = {}) {
  const calls = [];
  return {
    calls,
    fetch: async (url, init) => {
      const direct = String(url) === "https://api.openai.com/v1/chat/completions";
      calls.push({ direct, body: JSON.parse(init.body) });
      if (direct) return answer("Nap at three.");
      if (gateway === "gone") throw new TypeError("fetch failed");
      return Response.json({ error: { message: "no" } }, { status: gateway });
    },
  };
}

test("typed coaching: OpenAI answers with the same messages and safety rules, on the account's allowance", async () => {
  for (const gateway of [402, 503, "gone"])
    for (const extra of [{}, { surface: "text" }, { microphone: true }]) {
      const db = ledger();
      const spy = writers({ gateway });
      const h = loadRoute("ai", { db, spy, env: ENV });
      const res = await h.post({ request: jsonRequest(coachBody("When should I nap?", extra)) });
      assert.equal(res.status, 200);
      assert.match(await res.text(), /Nap at three/);
      await settle();
      const [a, b] = spy.calls;
      assert.equal(b.direct, true);
      assert.deepEqual(b.body.messages, a.body.messages);
      assert.equal(b.body.model, "gpt-4.1-mini");
      assert.equal("reasoning_effort" in b.body, false);
      assert.equal(b.body.max_tokens, a.body.max_tokens);
      assert.equal(booked(db).length, 1);
      assert.ok(db.aiLog.some((r) => r.intent === "coach" && r.status === "ok"));
      assert.ok(db.debited > 0);
    }
});

test("a crisis message goes to nobody, and without the present permission nothing does", async () => {
  for (const [text, setup] of [
    ["I want to kill myself", {}],
    ["When should I nap?", { consent: { ai_data_sharing: "2026-11-15" } }],
  ]) {
    const spy = writers();
    const h = loadRoute("ai", { db: ledger(setup), spy, env: ENV });
    await (await h.post({ request: jsonRequest(coachBody(text)) })).text();
    assert.equal(spy.calls.length, 0);
  }
});

test("the permission and the privacy pages say that OpenAI stands in for Google Gemini", () => {
  for (const f of [
    "src/lib/ai/consent.ts",
    "src/routes/legal.privacy.tsx",
    "src/routes/legal.third-parties.tsx",
  ])
    assert.match(
      read(f).replace(/\s+/g, " "),
      /[Ww]hen Google Gemini is not available,? (OpenAI )?also (receives )?your coach messages/,
      f,
    );
});
