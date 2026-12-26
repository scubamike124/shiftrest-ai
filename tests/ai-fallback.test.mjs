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

/** `rows`: what the fallback has cost in the last day; `readable: false`: it cannot be summed up. The
 *  table is the same for every server that is given `table`. Each answer takes a moment, as a database's. */
function ledger({ rows = [], readable = true, table = [...rows], ...rest } = {}) {
  const db = fakeDb(rest);
  const from = db.from;
  const later = (value) => (ok, no) =>
    new Promise((r) => setTimeout(r, 1)).then(value).then(ok, no);
  db.from = (name) => {
    const q = from(name);
    if (name !== "ai_log") return q;
    const chain = (answer) => {
      const asked = {};
      const c = new Proxy(
        {},
        {
          get: (_t, k) =>
            k === "then" ? later(() => answer(asked)) : (...a) => ((asked[k] = a), c),
        },
      );
      return c;
    };
    return new Proxy(q, {
      get: (t, k) =>
        k === "select"
          ? () =>
              chain(({ range }) =>
                readable
                  ? { data: table.slice(range[0], range[1] + 1), error: null }
                  : { data: null, error: { message: "down" } },
              )
          : k === "delete"
            ? () =>
                chain(({ eq }) => {
                  table.splice(
                    table.findIndex((r) => r.id === eq[1]),
                    1,
                  );
                  return { error: null };
                })
            : k === "insert"
              ? (row) => {
                  t.insert(row);
                  if (row.intent !== "ai_fallback") return q;
                  return { then: later(() => (table.push(row), { error: null })) };
                }
              : t[k],
    });
  };
  return db;
}
/** OpenAI's connection for reading aloud: `parts` answers are asked for, each comes in two pieces. */
function reader({ fails = false, opensAfter = 1, breaks = false } = {}) {
  const sent = [];
  let opened = 0;
  let closed = 0;
  class WebSocket {
    on = (type, h) => void ((this.h ??= {})[type] = h);
    once = (type, h) => type === "open" && setTimeout(h, opensAfter);
    constructor(url, { headers }) {
      opened++;
      Object.assign(this, { url, headers });
      sent.push({ url, headers });
    }
    send(data) {
      const e = JSON.parse(data);
      if (breaks) throw new Error("gone");
      sent.push(e);
      if (e.type !== "response.create") return;
      const say = (x) => setTimeout(() => this.h.message(JSON.stringify(x)), 1);
      if (fails) return say({ type: "error", error: { code: "no" } });
      for (const b of ["AQID", "BAUG"]) say({ type: "response.output_audio.delta", delta: b });
      say({ type: "response.done", response: { status: "completed" } });
    }
    close() {
      closed++;
    }
  }
  return { sent, stubs: { ws: { WebSocket } }, opened: () => opened, closed: () => closed };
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
      const voice = reader();
      const h = loadRoute(route, { db, spy, env: ENV, stubs: voice.stubs });
      const res = await h.post({ request: request() });
      assert.equal(res.status, 200, String(gateway));
      if (route === "stt") {
        assert.equal((await res.json()).text, "When should I nap?");
        assert.deepEqual(ways(spy), ["gateway", "openai"]);
        const { init } = spy.calls[1];
        assert.equal(init.headers.Authorization, "Bearer openai-example");
        assert.equal(init.body.get("model"), "gpt-transcribe");
      } else {
        // The page has not asked for raw samples: it gets them as a file.
        assert.equal(res.headers.get("content-type"), "audio/wav");
        assert.equal((await res.arrayBuffer()).byteLength, 44 + 6);
        const [door, session, ask] = voice.sent;
        assert.match(
          door.url,
          /^wss:\/\/api\.openai\.com\/v1\/realtime\?model=gpt-realtime-2\.1-mini$/,
        );
        assert.equal(door.headers.Authorization, "Bearer openai-example");
        assert.equal(session.session.audio.output.voice, "sage");
        assert.match(session.session.instructions, /word for word/);
        assert.equal(ask.response.input[0].content[0].text, "TEXT:\nNap at three.");
      }
      await settle();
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
  const h = loadRoute("stt", { db: ledger(), spy, env: ENV });
  for (let i = 0; i < 3; i++) assert.equal((await h.post({ request: sttRequest() })).status, 200);
  assert.deepEqual(ways(spy), ["gateway", "openai", "openai", "openai"]);
  // Down for another reason: after two failures in a row.
  const down = providers({ gateway: 503 });
  const k = loadRoute("stt", { db: ledger(), spy: down, env: ENV });
  for (let i = 0; i < 3; i++) await k.post({ request: sttRequest() });
  assert.deepEqual(ways(down), ["gateway", "openai", "gateway", "openai", "openai"]);
});

test("one service that fails does not take the gateway from the others; a refusal is no failure", async () => {
  const { gatewayOrDirect } = loadRoute("stt", { db: ledger(), spy: providers(), env: ENV }).load(
    "src/lib/ai/direct.server.ts",
  );
  const ask = async (service, status, alsoDown) => {
    let asked = false;
    await gatewayOrDirect(async () => ((asked = true), new Response("", { status })), {
      userId: USER,
      service,
      model: "m",
      usd: 0.001,
      direct: async () => new Response("ok"),
      alsoDown,
    });
    return asked;
  };
  await ask("stt", 503);
  await ask("stt", 503);
  assert.equal(await ask("stt", 200), false);
  assert.equal(await ask("ai", 200), true);
  for (let i = 0; i < 3; i++) assert.equal(await ask("tts", 400, () => true), true);
  // Without credits nobody is served there.
  await ask("ai", 402);
  assert.equal(await ask("tts", 200), false);
});

test("the listener leaves while the connection opens, or it breaks: closed, nothing is read", async () => {
  const slow = reader({ opensAfter: 60 });
  const h = loadRoute("tts", { db: ledger(), spy: providers(), env: ENV, stubs: slow.stubs });
  const leave = new AbortController();
  const request = new Request(ROUTES.tts(), { signal: leave.signal });
  setTimeout(() => leave.abort(), 25);
  assert.notEqual((await h.post({ request })).status, 200);
  await new Promise((r) => setTimeout(r, 90));
  assert.deepEqual([slow.opened(), slow.closed(), slow.sent.length], [1, 1, 1]);
  const broken = reader({ breaks: true });
  const k = loadRoute("tts", { db: ledger(), spy: providers(), env: ENV, stubs: broken.stubs });
  assert.equal((await k.post({ request: ROUTES.tts() })).status, 503);
  assert.equal(broken.closed(), 1);
});

test("the gateway knows neither model: OpenAI answers", async () => {
  const spy = providers({ gateway: 404 });
  const h = loadRoute("stt", { db: ledger(), spy, env: ENV });
  assert.equal((await h.post({ request: sttRequest() })).status, 200);
  assert.deepEqual(ways(spy), ["gateway", "gateway", "openai"]);
});

test("a long text is read in parts, whole, with one connection", async () => {
  const voice = reader();
  const h = loadRoute("tts", { db: ledger(), spy: providers(), env: ENV, stubs: voice.stubs });
  const text = "A short nap before the shift helps you to stay awake. ".repeat(70).trim();
  const res = await h.post({ request: jsonRequest({ text, format: "pcm" }, "/api/tts") });
  assert.equal(res.headers.get("x-tts-format"), "pcm;rate=24000");
  const bytes = (await res.arrayBuffer()).byteLength;
  const asked = voice.sent.filter((e) => e.type === "response.create");
  assert.equal(voice.opened(), 1);
  assert.ok(asked.length > 3);
  assert.equal(bytes, 6 * asked.length);
  const read = asked.map((e) => e.response.input[0].content[0].text.slice(6));
  assert.equal(read.join(" "), text);
  assert.ok(read.every((p) => p.endsWith(".")));
});

test("requests at the same time, on one server and on several, do not pass the sum of the day", async () => {
  const table = [cost(1.99)]; // room for a cent; each recording is booked at 0.0045
  const minute = () => {
    const form = new FormData();
    form.append("file", new Blob([new Uint8Array(120_000)]), "recording.webm");
    return new Request("https://restpilotai.com/api/stt", { method: "POST", body: form });
  };
  const spies = [];
  const servers = Array.from({ length: 3 }, () => {
    const spy = providers();
    spies.push(spy);
    return loadRoute("stt", { db: ledger({ table }), spy, env: ENV });
  });
  await Promise.all(servers.flatMap((h) => [1, 2, 3, 4].map(() => h.post({ request: minute() }))));
  const sent = () => spies.flatMap(ways).filter((w) => w === "openai").length;
  assert.ok(sent() <= 2, `${sent()} were sent`);
  const usd = table.reduce((n, r) => n + JSON.parse(r.error).usd, 0);
  assert.ok(usd <= 2, `${usd} are booked`);
  // What was not sent does not use up the day.
  assert.equal(table.length, 1 + sent());
});

test("one server alone uses the day up to its end", async () => {
  const table = [cost(1.99)];
  const spy = providers();
  const h = loadRoute("stt", { db: ledger({ table }), spy, env: ENV });
  const minute = () => {
    const form = new FormData();
    form.append("file", new Blob([new Uint8Array(120_000)]), "recording.webm");
    return new Request("https://restpilotai.com/api/stt", { method: "POST", body: form });
  };
  await Promise.all([1, 2, 3, 4].map(() => h.post({ request: minute() })));
  assert.equal(ways(spy).filter((w) => w === "openai").length, 2);
});

test("a new model of the gateway that it refuses after all is replaced too; the check page hears of it", async () => {
  const make = (extra) => {
    const form = new FormData();
    form.append("file", new Blob([new Uint8Array(2048)]), "recording.wav");
    if (extra) form.append("next", "1");
    return new Request("https://restpilotai.com/api/stt", { method: "POST", body: form });
  };
  const spy = providers({ gateway: 400 });
  const h = loadRoute("stt", { db: ledger(), spy, env: ENV });
  assert.equal((await h.post({ request: make(true) })).status, 502);
  assert.deepEqual(ways(spy), ["gateway"]);
  const day = Date.now;
  Date.now = () => Date.UTC(2027, 1, 26);
  try {
    assert.equal((await h.post({ request: make(false) })).status, 200);
  } finally {
    Date.now = day;
  }
  assert.deepEqual(ways(spy), ["gateway", "gateway", "openai"]);
});

test("what the way around costs is not shown as something the AI did for the person", () => {
  assert.match(read("src/lib/ai/decisions.ts"), /\.not\("intent", "like", "ai_fallback%"\)/);
});

test("a gateway that is only busy, or that refuses the request itself, is not replaced", async () => {
  for (const gateway of [429, 400]) {
    const spy = providers({ gateway });
    const h = loadRoute("stt", { db: ledger(), spy, env: ENV });
    assert.notEqual((await h.post({ request: sttRequest() })).status, 200);
    // Refused: the next model of the gateway is tried, but nobody else.
    assert.deepEqual(ways(spy), gateway === 400 ? ["gateway", "gateway"] : ["gateway"]);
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
  const both = providers();
  const { stubs } = reader({ fails: true });
  const b = loadRoute("tts", { db: ledger(), spy: both, env: ENV, stubs });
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
      assert.equal(b.body.model, "gpt-6-luna");
      // Its own names for "do not think first" and for the limit.
      assert.equal(b.body.reasoning_effort, "none");
      assert.equal(b.body.max_completion_tokens, a.body.max_tokens ?? 4000);
      assert.equal("max_tokens" in b.body || "temperature" in b.body, false);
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

test("no request goes to a model that OpenAI is about to switch off", () => {
  for (const f of ["direct", "read-aloud", "gateway"])
    assert.doesNotMatch(read(`src/lib/ai/${f}.server.ts`), /gpt-4|gpt-realtime"|tts-1|whisper/, f);
});
