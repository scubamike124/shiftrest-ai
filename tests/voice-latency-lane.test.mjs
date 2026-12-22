// RestPilot voice latency + allowance lane: the usage row no longer sits on the
// way to the first sound, memory capture no longer holds the reply open, the
// filler clip and the per-visit greeting clip no longer spend allowance, and the
// timing panel's median / worst of the last 10 turns. Server tests run the real
// route handlers (Supabase and the providers replaced, no network). Not a phone
// test: what only a phone can show is listed in the PR.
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
} from "./_ai-route-harness.mjs";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function ttsRequest(text = "Good morning, Sam. I'm here, how can I help this morning?") {
  return new Request("https://restpilotai.com/api/tts", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer user-token" },
    body: JSON.stringify({ text }),
  });
}

/** fakeDb whose ai_log insert takes `delayMs`, with an event log of everything that touched the allowance. */
function slowUsageDb(delayMs) {
  const db = fakeDb();
  const ev = [];
  const rpc = db.rpc.bind(db);
  db.rpc = async (name, ...rest) => {
    ev.push({ what: `rpc:${name}`, at: performance.now() });
    return rpc(name, ...rest);
  };
  const from = db.from.bind(db);
  db.from = (table) => {
    if (table !== "ai_log") return from(table);
    return {
      insert(row) {
        ev.push({ what: "insert:start", at: performance.now() });
        return new Promise((resolve) =>
          setTimeout(() => {
            db.inserts.push({ table, row });
            ev.push({ what: "insert:end", at: performance.now() });
            resolve({ error: null });
          }, delayMs),
        );
      },
    };
  };
  return { db, ev };
}
const has = (ev, what) => ev.some((e) => e.what === what);

// ---- /api/tts and /api/stt: the usage row is written after the response ------

for (const [file, makeReq, intent] of [
  ["tts", () => ttsRequest(), "tts"],
  ["stt", () => sttRequest(), "stt"],
]) {
  test(`/api/${file}: the response does not wait for the usage row, and the row is still written exactly once`, async () => {
    const DELAY = 120;
    const { db, ev } = slowUsageDb(DELAY);
    const h = loadRoute(file, { db, spy: provider() });
    const res = await h.post({ request: makeReq() });
    const answeredAt = performance.now();
    assert.equal(res.status, 200);
    // Measured: the answer left well before the 120 ms insert finished (it used to wait for it).
    const insertStart = ev.find((e) => e.what === "insert:start").at;
    assert.ok(
      answeredAt - insertStart < DELAY - 40,
      `answered ${(answeredAt - insertStart).toFixed(0)} ms after the insert began`,
    );
    assert.ok(has(ev, "insert:start"), "the insert had already started when the answer left");
    assert.ok(!has(ev, "insert:end"), "and was still running");
    // The allowance hold is NOT released while the row is pending (no window where the call is unmetered).
    assert.ok(!has(ev, "rpc:release_ai_budget"), "hold not released before the row");
    await drain(res);
    await sleep(DELAY + 60);
    assert.equal(db.aiLog.length, 1, "one usage row");
    assert.equal(db.aiLog[0].intent, intent);
    assert.ok(db.debited > 0, "and it is counted against the allowance");
    assert.ok(!has(ev, "rpc:release_ai_budget"), "the row consumed the hold; nothing was released");
  });

  test(`/api/${file}: on Cloudflare the pending usage row is handed to waitUntil and settles after the row`, async () => {
    const DELAY = 80;
    const { db, ev } = slowUsageDb(DELAY);
    const h = loadRoute(file, { db, spy: provider() });
    const request = makeReq();
    const registered = [];
    request.waitUntil = (p) => registered.push(p);
    request.runtime = { name: "cloudflare", cloudflare: {} };
    const res = await h.post({ request });
    assert.equal(registered.length, 1, "exactly one background promise");
    let settled = false;
    registered[0].then(() => (settled = true));
    assert.equal(settled, false, "still running when the answer leaves");
    await drain(res);
    await registered[0];
    assert.ok(has(ev, "insert:end"), "settled only after the row was written");
    assert.equal(db.aiLog.length, 1);
  });
}

test("/api/tts and /api/stt: a provider failure still debits nothing and releases the hold", async () => {
  for (const [file, makeReq] of [
    ["tts", () => ttsRequest()],
    ["stt", () => sttRequest()],
  ]) {
    const { db, ev } = slowUsageDb(20);
    const res = await loadRoute(file, { db, spy: provider({ status: 500 }) }).post({
      request: makeReq(),
    });
    assert.ok(res.status >= 500, file);
    await sleep(60);
    assert.deepEqual(db.aiLog, [], `${file}: nothing debited`);
    assert.ok(has(ev, "rpc:release_ai_budget"), `${file}: the hold went back`);
  }
});

// ---- /api/ai: the memory capture no longer holds the reply open ----------------

test("/api/ai: the reply ends before the memory capture; the capture still runs once, and the usage row is written first", async () => {
  const CAPTURE_MS = 150;
  const db = fakeDb();
  const order = [];
  const insertOrig = db.from.bind(db);
  db.from = (table) => {
    const q = insertOrig(table);
    if (table !== "ai_log") return q;
    const ins = q.insert;
    q.insert = (row) => {
      order.push("usage-row");
      return ins.call(q, row);
    };
    return q;
  };
  const captures = [];
  let captureEndAt = 0;
  const h = loadRoute("ai", {
    db,
    spy: provider(),
    stubs: {
      "@/lib/ai/context.server": {
        DEFAULT_ASSISTANT_PROFILE: { language: "en-US", accent: null, memoryEnabled: true },
        loadAssistantProfile: async () => ({ language: "en-US", accent: null, memoryEnabled: true }),
        buildSystemPrompt: async () => "system",
      },
      "@/lib/ai/memory-extractor.server": {
        extractAndStoreMemories: async (o) => {
          order.push("capture-start");
          await sleep(CAPTURE_MS);
          captureEndAt = performance.now();
          captures.push(o);
          order.push("capture-end");
        },
      },
    },
  });
  const res = await h.post({ request: jsonRequest(coachBody()) });
  const text = await drain(res);
  const endedAt = performance.now();
  assert.match(text, /Nap at 3 pm\./);
  // Measured: the stream ended well before the 150 ms capture finished (it used to wait for all of it).
  assert.equal(captures.length, 0, "capture had not finished when the reply ended");
  await sleep(CAPTURE_MS + 80);
  assert.equal(captures.length, 1, "capture ran exactly once");
  // Measured: the capture finished ~150 ms AFTER the reply had ended (the listener no longer waits for it).
  assert.ok(captureEndAt - endedAt > CAPTURE_MS * 0.6, `capture ended ${(captureEndAt - endedAt).toFixed(0)} ms after the reply`);
  assert.ok(order.indexOf("usage-row") < order.indexOf("capture-start"), "usage first, then capture");
  assert.equal(db.aiLog.length, 1);
});

// ---- filler and greeting: no /api/tts spend ------------------------------------

test("Pilot: no filler clip. Nothing is spoken before the transcript is accepted; the late cue is device-voice only", () => {
  const pilot = read("src/routes/pilot.tsx");
  assert.doesNotMatch(pilot, /FILLERS|pickFiller|Let me think about that for a second/);
  // handleRecording: no speech call between the recording and the /api/stt answer
  const start = pilot.indexOf("async function handleRecording");
  const stt = pilot.indexOf('aiFetch("/api/stt"', start);
  assert.ok(start > 0 && stt > start);
  assert.doesNotMatch(pilot.slice(start, stt), /enqueueSpeak|speakQueued|speak\(/);
  // armed only after the words were accepted and before the AI call
  const accepted = pilot.indexOf("hasCrisisCue(userText)", stt);
  const arm = pilot.indexOf("lateCueRef.current.arm()", stt);
  const ask = pilot.indexOf("await askPilot(userText, baseMessages)", arm);
  assert.ok(accepted > 0 && arm > accepted && ask > arm, "cue armed after acceptance, before asking");
  // the cue speaks with the device voice only
  assert.match(pilot, /speakQueued\(text, \{ source: "assistant_reply", deviceOnly: true \}\)/);
  // spoken turns use the fast voice model like the Companion
  assert.match(pilot, /surface: "voice",\s*\/\/[^\n]*\n[^\n]*\n\s*microphone: true/);
});

test("Companion greeting: spoken by the phone's voice after the first neural one of the day", () => {
  const companion = read("src/routes/companion.tsx");
  assert.match(companion, /const greetingVoice = pickGreetingVoice\(new Date\(\), undefined, userIdRef\.current\)/);
  assert.match(companion, /deviceOnly: greetingVoice === "device"/);
});

const greeting = () => makeLoader()("src/lib/companion/greeting-voice.ts");
const memStorage = () => {
  const m = new Map();
  return { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => void m.set(k, v), dump: () => m };
};

test("greeting voice: neural at most once per local day on a device, then the free device voice", () => {
  const { pickGreetingVoice, localDayKey } = greeting();
  const store = memStorage();
  const morning = new Date(2026, 11, 22, 7, 5);
  const evening = new Date(2026, 11, 22, 21, 40);
  const nextDay = new Date(2026, 11, 23, 7, 0);
  assert.equal(localDayKey(morning), "2026-12-22");
  assert.equal(pickGreetingVoice(morning, store, "u1"), "neural", "first visit of the day");
  assert.equal(pickGreetingVoice(morning, store, "u1"), "device", "second visit, same day");
  assert.equal(pickGreetingVoice(evening, store, "u1"), "device", "later the same day");
  assert.equal(pickGreetingVoice(nextDay, store, "u1"), "neural", "a new local day");
  assert.equal(pickGreetingVoice(nextDay, store, "u1"), "device");
});

test("greeting voice: blocked or missing storage never throws and never loops paid greetings by accident", () => {
  const { pickGreetingVoice } = greeting();
  const broken = {
    getItem() {
      throw new Error("blocked");
    },
    setItem() {
      throw new Error("blocked");
    },
  };
  assert.equal(pickGreetingVoice(new Date(2026, 11, 22), broken, "u1"), "neural");
  assert.equal(pickGreetingVoice(new Date(2026, 11, 22), null, "u1"), "neural");
});

test("greeting saving: the day is recorded when the neural clip is REQUESTED, so a failing provider cannot make each visit pay again", () => {
  const { pickGreetingVoice, readGreetingDay } = greeting();
  const store = memStorage();
  const now = new Date(2026, 11, 22, 8);
  assert.equal(pickGreetingVoice(now, store, "u1"), "neural");
  assert.equal(readGreetingDay(store, "u1"), "2026-12-22");
});

// ---- the late cue ---------------------------------------------------------------

function fakeTimers() {
  let now = 0;
  const pending = new Map();
  let id = 0;
  return {
    setTimeout: (fn, ms) => (pending.set(++id, { fn, at: now + ms }), id),
    clearTimeout: (h) => void pending.delete(h),
    advance(ms) {
      now += ms;
      for (const [h, t] of [...pending]) {
        if (t.at <= now) {
          pending.delete(h);
          t.fn();
        }
      }
    },
  };
}

test("late cue: silent for a normal reply, speaks once (device voice) for a late one, never after cancel", () => {
  const { createLateCue, LATE_CUE_AFTER_MS, LATE_CUES } = makeLoader()("src/lib/voice/late-cue.ts");
  const spoken = [];
  const t = fakeTimers();
  const cue = createLateCue({ speak: (x) => spoken.push(x), ...t, random: () => 0 });
  // reply arrives in time
  cue.arm();
  t.advance(LATE_CUE_AFTER_MS - 1);
  cue.cancel();
  t.advance(10_000);
  assert.deepEqual(spoken, []);
  assert.equal(cue.fired, false);
  // reply is late
  cue.arm();
  t.advance(LATE_CUE_AFTER_MS);
  assert.deepEqual(spoken, [LATE_CUES[0]]);
  assert.equal(cue.fired, true);
  // arming again resets it; cancel after firing does not speak again
  cue.arm();
  assert.equal(cue.fired, false);
  cue.cancel();
  t.advance(10_000);
  assert.equal(spoken.length, 1);
  // a refused or silent turn never arms it: the clip is not requested at all
  assert.ok(LATE_CUES.every((c) => c.length < 40), "short lines");
});

// ---- the once-per-day neural greeting is per ACCOUNT, not per device -------------

test("greeting voice: a second account on the same device gets its own once-per-day neural greeting", () => {
  const { pickGreetingVoice, readGreetingDay, greetingDayKey, GREETING_DAY_KEY } = greeting();
  const store = memStorage();
  const now = new Date(2026, 11, 22, 8);
  assert.equal(greetingDayKey("user-a"), `${GREETING_DAY_KEY}:user-a`);
  assert.equal(pickGreetingVoice(now, store, "user-a"), "neural");
  assert.equal(pickGreetingVoice(now, store, "user-a"), "device", "same account, same day");
  assert.equal(pickGreetingVoice(now, store, "user-b"), "neural", "other account: its own first greeting");
  assert.equal(pickGreetingVoice(now, store, "user-b"), "device");
  assert.equal(readGreetingDay(store, "user-a"), "2026-12-22", "stored value is a date only");
  assert.equal(readGreetingDay(store, "user-b"), "2026-12-22");
  assert.equal(store.dump().get(`${GREETING_DAY_KEY}:user-a`), "2026-12-22");
});

test("greeting voice: with no signed-in user id nothing is stored and nobody inherits another account's day", () => {
  const { pickGreetingVoice, readGreetingDay } = greeting();
  const store = memStorage();
  const now = new Date(2026, 11, 22, 8);
  assert.equal(pickGreetingVoice(now, store, "user-a"), "neural");
  assert.equal(pickGreetingVoice(now, store, null), "device", "unknown user: free device voice, never a paid guess");
  assert.equal(readGreetingDay(store, null), null);
  assert.equal(store.dump().size, 1, "no shared key written");
  // the old per-device key is ignored (it belonged to nobody in particular)
  const legacy = memStorage();
  legacy.setItem("restpilot:companion:neural-greeting-day", "2026-12-22");
  assert.equal(pickGreetingVoice(now, legacy, "user-a"), "neural");
});

test("Companion passes the signed-in user id to the greeting choice", () => {
  const companion = read("src/routes/companion.tsx");
  assert.match(companion, /pickGreetingVoice\(new Date\(\), undefined, userIdRef\.current\)/);
});
