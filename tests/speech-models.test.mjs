// OpenAI switches the reading voice off on 6 January 2027 and speech recognition on 26 February; the
// Lovable gateway refuses them from then on. Nothing may change before, and nothing may stop then.
// Real route handlers, stand-in gateway in the shapes of @lovable.dev/ai-gateway 0.4.1.
import assert from "node:assert/strict";
import test from "node:test";
import { fakeDb, jsonRequest, loadRoute, read, settle, sttRequest } from "./_ai-route-harness.mjs";

const OLD = { tts: "openai/gpt-4o-mini-tts", stt: "openai/gpt-4o-mini-transcribe" };
const NEW = { tts: "google/gemini-2.5-flash-tts", stt: "google/gemini-3.5-transcribe" };
const SAMPLES = new Uint8Array(4800).fill(7);

/** Three pieces, each after `ms`, unless the request is given up. */
const slowly = (ms, signal) => {
  let n = 0;
  return new ReadableStream({
    async pull(c) {
      if (n++ === 3) return c.close();
      await new Promise((r) => setTimeout(r, ms));
      signal?.throwIfAborted();
      c.enqueue(SAMPLES);
    },
  });
};
/** `off`: the status with which the gateway refuses the old models. */
function gateway({
  off = null,
  bad = false,
  drip = 0,
  type = "audio/L16;codec=pcm;rate=24000",
} = {}) {
  const asked = [];
  return {
    asked,
    fetch: async (url, init) => {
      const speech = String(url).endsWith("/audio/speech");
      const body = speech ? JSON.parse(init.body) : Object.fromEntries(init.body);
      asked.push(body);
      if (bad || (off && body.model.startsWith("openai/")))
        return Response.json({ error: { message: "no" } }, { status: off ?? 400 });
      if (!speech) return Response.json({ text: "When should I nap?" });
      return body.model.startsWith("google/")
        ? new Response(drip ? slowly(drip, init.signal) : SAMPLES, {
            headers: type ? { "content-type": type } : {},
          })
        : new Response(new Uint8Array([0xff, 0xf3, 1, 2]), {
            headers: { "content-type": "audio/mpeg" },
          });
    },
  };
}
const say = (extra) => jsonRequest({ text: "Nap at three.", ...extra }, "/api/tts");
const REQUEST = { tts: say, stt: sttRequest };
const models = (g) => g.asked.map((b) => b.model);
async function onDay(t, day, run) {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse(`${day}T12:00:00Z`) });
  await run();
}

for (const route of ["tts", "stt"]) {
  test(`${route}: nothing changes while the model is there`, async (t) => {
    await onDay(t, route === "tts" ? "2027-01-04" : "2027-02-24", async () => {
      const g = gateway();
      const h = loadRoute(route, { db: fakeDb(), spy: g });
      assert.equal((await h.post({ request: REQUEST[route]() })).status, 200);
      assert.deepEqual(models(g), [OLD[route]]);
    });
  });

  test(`${route}: the successor is used from the day before, by itself`, async (t) => {
    await onDay(t, route === "tts" ? "2027-01-05" : "2027-02-25", async () => {
      const g = gateway();
      const db = fakeDb();
      const h = loadRoute(route, { db, spy: g });
      assert.equal((await h.post({ request: REQUEST[route]() })).status, 200);
      assert.deepEqual(models(g), [NEW[route]]);
      assert.equal(db.aiLog.at(-1).model, NEW[route]);
      assert.ok(db.debited > 0);
    });
  });

  test(`${route}: a gateway that refuses the model earlier is not asked for it again`, async () => {
    for (const off of [400, 404, 410]) {
      const g = gateway({ off });
      const h = loadRoute(route, { db: fakeDb(), spy: g });
      for (let i = 0; i < 2; i++)
        assert.equal((await h.post({ request: REQUEST[route]() })).status, 200);
      assert.deepEqual(models(g), [OLD[route], NEW[route], NEW[route]]);
      await settle();
      assert.equal(h.alerts.filter((a) => a.message === "speech_model_replaced").length, 1);
    }
  });

  test(`${route}: a request that both refuse fails as before`, async () => {
    const h = loadRoute(route, { db: fakeDb(), spy: gateway({ bad: true }) });
    assert.equal((await h.post({ request: REQUEST[route]() })).status, 502);
    assert.equal(
      h.alerts.some((a) => a.message === "speech_model_replaced"),
      false,
    );
  });
}

test("Google's request: its own shape, the chosen voice, the text marked as something to read", async () => {
  const g = gateway();
  const h = loadRoute("tts", { db: fakeDb(), spy: g });
  await h.post({ request: say({ next: true, voice: "ash", mode: "sleep" }) });
  const [b] = g.asked;
  assert.equal("input" in b || "voice" in b || "response_format" in b, false);
  assert.deepEqual(b.generationConfig.responseModalities, ["AUDIO"]);
  assert.equal(
    b.generationConfig.speechConfig.voiceConfig.prebuiltVoiceConfig.voiceName,
    "Schedar",
  );
  const text = b.contents[0].parts[0].text;
  assert.match(text, /word for word\. Add nothing/);
  assert.match(text, /TEXT:\nNap at three\.$/);
  assert.match(text, /Speak a little slowly/);
  assert.doesNotMatch(text, /Respond in/);
});

test("its raw samples: played while they come in, or a whole WAV file for everybody else", async () => {
  for (const type of ["audio/L16;codec=pcm;rate=24000", null]) {
    const h = loadRoute("tts", { db: fakeDb(), spy: gateway({ type }) });
    const live = await h.post({ request: say({ next: true, format: "pcm" }) });
    assert.equal(live.headers.get("x-tts-format"), "pcm;rate=24000");
    assert.equal((await live.arrayBuffer()).byteLength, SAMPLES.length);
    const whole = await h.post({ request: say({ next: true }) });
    assert.equal(whole.headers.get("content-type"), "audio/wav");
    const v = new DataView(await whole.arrayBuffer());
    assert.equal(v.byteLength, 44 + SAMPLES.length);
    assert.deepEqual([v.getUint32(0), v.getUint32(8)], [0x52494646, 0x57415645]); // RIFF, WAVE
    assert.deepEqual([v.getUint32(24, true), v.getUint32(40, true)], [24000, SAMPLES.length]);
  }
});

test("a long text that takes longer than the wait for its beginning is not cut off", async () => {
  // The route waits 12 s for the beginning; here the clock runs a hundred times faster.
  const h = loadRoute("tts", { db: fakeDb(), spy: gateway({ drip: 60 }), fast: 100 });
  const res = await h.post({ request: say({ next: true }) });
  assert.equal(res.status, 200);
  assert.equal((await res.arrayBuffer()).byteLength, 44 + 3 * SAMPLES.length);
});

test("each voice people can choose has a successor", () => {
  const ids = [...read("src/lib/voice/profile.ts").matchAll(/\{ id: "(\w+)"/g)].map((m) => m[1]);
  assert.equal(ids.length, 9);
  for (const id of ids)
    assert.match(read("src/lib/ai/speech-models.server.ts"), new RegExp(`  ${id}: "[A-Z]\\w+"`));
});

test("before Google hears anybody, the permission and the privacy pages say so", () => {
  for (const f of [
    "src/lib/ai/consent.ts",
    "src/routes/legal.privacy.tsx",
    "src/routes/legal.third-parties.tsx",
  ]) {
    const text = read(f).replace(/\s+/g, " ");
    assert.match(text, /[Ff]or speech.{0,80} your voice recordings, the text read aloud to you/, f);
    assert.match(
      text,
      /when Google Gemini is not available,.{0,30} also (receives )?the same data as listed (above )?for Google Gemini/,
      f,
    );
  }
});
