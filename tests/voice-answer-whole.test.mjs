// The first test on a real iPhone (2026-12-25): the Companion spoke for two seconds and stopped. The sound
// was played whole; the ANSWER was cut. The spoken answer was limited to 180 tokens, the model's hidden
// thinking counts against that limit, and what was left was 15 and 28 characters. The model here behaves
// the same way: it thinks as much as it is asked to, and stops when its limit is reached.
import assert from "node:assert/strict";
import test from "node:test";
import {
  coachBody,
  drain,
  fakeDb,
  jsonRequest,
  loadRoute,
  makeLoader,
  settle,
} from "./_ai-route-harness.mjs";

const ANSWER =
  "A ninety minute nap at three works best today. Keep the room dark and cool, and set your phone aside. " +
  "Have your last coffee before noon, and eat something light when you wake up. " +
  "Then get ten minutes of bright light before you leave for your shift.";
const TOKEN = 4; // characters

/** Thinking tokens per model and hint; the light model does not think unless it is asked to. */
const thinking = (body) =>
  /flash-lite/.test(body.model)
    ? body.reasoning_effort
      ? 170
      : 0
    : body.reasoning_effort
      ? 170
      : 600;

function thinkingModel() {
  const calls = [];
  return {
    calls,
    fetch: async (_url, init) => {
      const body = JSON.parse(init.body);
      calls.push({ body: init.body });
      const room = Math.max(0, (body.max_tokens ?? 65_000) - thinking(body));
      const text = ANSWER.slice(0, room * TOKEN);
      const cut = text.length < ANSWER.length;
      const frames = [
        { choices: [{ delta: { content: text }, finish_reason: cut ? "length" : "stop" }] },
        {
          choices: [],
          usage: {
            prompt_tokens: 1800,
            completion_tokens: thinking(body) + Math.ceil(text.length / TOKEN),
          },
        },
      ];
      return new Response(
        frames.map((f) => `data: ${JSON.stringify(f)}\n\n`).join("") + "data: [DONE]\n\n",
        { status: 200, headers: { "content-type": "text/event-stream" } },
      );
    },
  };
}
const heard = (sse) =>
  sse
    .split("\n")
    .filter((l) => l.startsWith("data: {"))
    .map((l) => JSON.parse(l.slice(6)).choices?.[0]?.delta?.content ?? "")
    .join("");

for (const [name, extra] of [
  ["a spoken question", { microphone: true }],
  ["a typed question in the Companion", {}],
])
  test(`${name} gets its whole answer although the model thinks first`, async () => {
    const db = fakeDb();
    const spy = thinkingModel();
    const h = loadRoute("ai", { db, spy });
    const res = await h.post({
      request: jsonRequest(coachBody("When should I nap?", { surface: "voice", ...extra })),
    });
    assert.equal(heard(await drain(res)), ANSWER);
    await settle();
    assert.equal(db.aiLog[0].status, "ok");
  });

test("the light model for spoken questions is not asked to think: the first word comes sooner", async () => {
  const spy = thinkingModel();
  const h = loadRoute("ai", { db: fakeDb(), spy });
  await drain(
    await h.post({ request: jsonRequest(coachBody("Hi", { surface: "voice", microphone: true })) }),
  );
  const body = JSON.parse(spy.calls[0].body);
  assert.match(body.model, /flash-lite/);
  assert.equal("reasoning_effort" in body, false);
});

test("an answer that is cut at the limit is not logged as a good one", async () => {
  const db = fakeDb();
  const spy = thinkingModel();
  const real = spy.fetch;
  spy.fetch = (u, init) =>
    real(u, { ...init, body: JSON.stringify({ ...JSON.parse(init.body), max_tokens: 10 }) });
  const h = loadRoute("ai", { db, spy });
  await drain(
    await h.post({ request: jsonRequest(coachBody("Hi", { surface: "voice", microphone: true })) }),
  );
  await settle();
  assert.equal(db.aiLog[0].status, "partial");
});

// ---- Voice A ----------------------------------------------------------------

function realtime(answers) {
  const sent = [];
  const commands = [];
  let heard = () => {};
  class Ws {
    once(type, h) {
      if (type === "open") setImmediate(h);
    }
    on(type, h) {
      if (type === "message") heard = h;
    }
    send(d) {
      commands.push(JSON.parse(d));
    }
    close() {}
  }
  const { connectRealtime } = makeLoader(
    { ws: { WebSocket: Ws } },
    {
      process,
      FormData,
      AbortSignal,
      AbortController,
      setTimeout,
      clearTimeout,
      fetch: async (_url, init) => {
        if (init.body instanceof FormData) sent.push(JSON.parse(init.body.get("session")));
        return answers.shift()();
      },
    },
  )("src/lib/live/realtime-control.server.ts");
  return {
    sent,
    commands,
    event: (e) => heard(JSON.stringify(e)),
    start: () =>
      connectRealtime({
        apiKey: "k",
        sdp: "v=0",
        instructions: "i",
        voice: "marin",
        input: [],
        safetyId: "s",
      }),
  };
}
const accepted = () =>
  new Response("v=0 answer", { status: 201, headers: { location: "/calls/rtc_1" } });

test("voice A has room for a minute of speech, thinks as little as possible and answers after a short pause", async () => {
  const r = realtime([accepted]);
  await r.start();
  assert.ok(r.sent[0].max_output_tokens >= 60 * 20, "20 tokens are one second of speech");
  assert.deepEqual(r.sent[0].reasoning, { effort: "minimal" });
  assert.equal(r.sent[0].audio.input.turn_detection.eagerness, "high");
});

test("a voice service that does not know the thinking hint still starts the call", async () => {
  const r = realtime([
    () =>
      Response.json(
        { error: { message: "Unsupported parameter: session.reasoning" } },
        { status: 400 },
      ),
    accepted,
  ]);
  await r.start();
  assert.equal("reasoning" in r.sent[1], false);
  const other = realtime([() => Response.json({ error: { code: "bad_sdp" } }, { status: 400 })]);
  await assert.rejects(other.start());
  assert.equal(other.sent.length, 1, "nothing else is asked twice");
});

test("voice A says so when its answer has reached the limit, once, and only then", async () => {
  const r = realtime([accepted]);
  const control = await r.start();
  await control[Symbol.asyncIterator]().next(); // the control connection is open
  const done = (status, reason, metadata) =>
    r.event({
      type: "response.done",
      response: { status, status_details: { reason }, metadata, usage: {} },
    });
  done("completed");
  done("cancelled", "turn_detected");
  done("incomplete", "content_filter");
  assert.deepEqual(r.commands, []);
  done("incomplete", "max_output_tokens");
  assert.equal(r.commands.length, 1);
  const { type, response } = r.commands[0];
  assert.equal(type, "response.create");
  assert.match(response.instructions, /"I had to stop there\. Ask me to go on\."/);
  assert.deepEqual(response.input, [], "without the conversation: that costs next to nothing");
  done("incomplete", "max_output_tokens", response.metadata);
  assert.equal(r.commands.length, 1, "never a second time for the line itself");
  r.event({ type: "response.output_audio_transcript.delta", delta: "Then you could" });
  assert.ok(control);
});
