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
  provider,
  read,
  settle,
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
  assert.equal(b.max_tokens, 180);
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

test("after a rejection the hint is not sent again (no extra round trip on every turn)", async () => {
  const spy = provider({ statuses: [400, 200, 200] });
  const h = loadRoute("ai", { db: fakeDb(), spy });
  await drain(await h.post({ request: jsonRequest(coachBody()) }));
  await settle();
  await drain(await h.post({ request: jsonRequest(coachBody()) }));
  await settle();
  assert.equal(spy.calls.length, 3, "2 for the first turn, 1 for the second");
  assert.equal("reasoning_effort" in bodyOf(spy.calls[2]), false);
  assert.deepEqual(bodyOf(spy.calls[2]).stream_options, { include_usage: true });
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
  const getUser = db.auth.getUser;
  db.auth.getUser = async (t) => {
    authLookups++;
    return getUser(t);
  };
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
    "requireUser is the only session check (stubbed here): no second getUser",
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

// ---- the gates stay strictly ordered (consent -> rate limit -> budget) ------

test("the consent, rate-limit and budget gates are still awaited one after another in every voice route", () => {
  for (const file of ["ai", "stt", "tts"]) {
    const src = read(`src/routes/api/${file}.ts`);
    const at = (n) => src.indexOf(n);
    assert.ok(at("await requireAIConsent(") > 0, `${file}: consent is awaited`);
    assert.ok(
      at("await requireAIConsent(") < at("await enforceRateLimit("),
      `${file}: consent before rate limit`,
    );
    assert.ok(
      at("await enforceRateLimit(") < at("await requireAIBudget("),
      `${file}: rate limit before budget`,
    );
    assert.ok(
      !/Promise\.all\([^)]*(requireAIConsent|enforceRateLimit|requireAIBudget)/s.test(src),
      `${file}: gates are not run in parallel`,
    );
  }
});

// ---- the system prompt is unchanged by running its reads together -----------

test("buildSystemPrompt runs its context reads together and keeps the block order", async () => {
  const { makeLoader } = await import("./_ai-route-harness.mjs");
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
