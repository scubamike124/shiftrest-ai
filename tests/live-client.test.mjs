// The page's side of a live call: the microphone is open only while the user may speak, it is closed
// however the call ends, and a call cannot be left open. The real LiveClient; WebRTC, microphone,
// audio element and clock are stand-ins, so this proves the logic, not an iPhone.
import assert from "node:assert/strict";
import test from "node:test";
import { makeLoader, read, USER } from "./_ai-route-harness.mjs";

function rig({ mic = "ok", answer = null, quiet = false, micAfter = 0, more = {} } = {}) {
  let now = 0;
  let id = 0;
  const jobs = new Map();
  const flush = async () => {
    for (let i = 0; i < 12; i++) await new Promise((r) => setImmediate(r));
  };
  const at = (fn, ms, every) => (jobs.set(++id, { fn, at: now + ms, every }), id);
  const pass = async (ms) => {
    const end = now + ms;
    for (;;) {
      const next = [...jobs].filter(([, j]) => j.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
      if (!next) break;
      const [k, j] = next;
      now = Math.max(now, j.at);
      if (j.every) j.at = now + j.every;
      else jobs.delete(k);
      j.fn();
      await flush();
    }
    now = end;
    await flush();
  };
  const mics = [];
  /** How often a track cannot be put on the connection. */
  const swaps = { fail: 0 };
  const swapped = (pc) => async (x) => {
    if (swaps.fail > 0 && swaps.fail--) throw new Error("InvalidStateError");
    pc.sending = x;
  };
  const log = [];
  const out = {
    answers: [],
    status: [],
    ends: [],
    turns: [],
    text: [],
    unanswered: [],
    crisis: 0,
    aborted: false,
  };
  const track = () => {
    const h = {};
    const t = {
      muted: false,
      live: true,
      get readyState() {
        return t.live ? "live" : "ended";
      },
      stop: () => (t.live = false),
      addEventListener: (n, f) => (h[n] ??= []).push(f),
      fire: (n) => h[n]?.forEach((f) => f()),
    };
    return t;
  };
  const pcs = [];
  let level = 0;
  let own = 0;
  let send;
  const { LiveClient } = makeLoader(
    {},
    {
      AbortController,
      TextDecoder,
      setTimeout: (fn, ms) => at(fn, ms),
      clearTimeout: (k) => jobs.delete(k),
      setInterval: (fn, ms) => at(fn, ms, ms),
      clearInterval: (k) => jobs.delete(k),
      Date: { now: () => now },
    },
  )("src/lib/live/live-client.ts");
  const audio = {
    srcObject: null,
    muted: false,
    paused: true,
    play() {
      audio.paused = false;
      return Promise.resolve();
    },
    pause() {
      audio.paused = true;
    },
  };
  const silent = track();
  const client = new LiveClient({
    audio,
    silence: () => silent,
    quiet: () => quiet,
    getUserMedia: () => {
      log.push("mic asked");
      if (mic !== "ok") return Promise.reject(Object.assign(new Error(), { name: mic }));
      const t = track();
      mics.push(t);
      const granted = { getTracks: () => [t], getAudioTracks: () => [t] };
      return micAfter
        ? new Promise((r) => at(() => r(granted), micAfter))
        : Promise.resolve(granted);
    },
    createPeer: () => {
      const h = {};
      const pc = {
        connectionState: "new",
        iceGatheringState: "complete",
        sending: null,
        commands: [],
        closed: false,
        addEventListener: (n, f) => (h[n] = f),
        addTrack: (t) => ((pc.sending = t), { replaceTrack: swapped(pc) }),
        addTransceiver: () => ({
          sender: { replaceTrack: swapped(pc) },
        }),
        createDataChannel: () => ({
          readyState: "open",
          send: (d) => {
            const c = JSON.parse(d);
            pc.commands.push(c.type);
            if (c.item) pc.typed = c.item;
          },
          addEventListener: (_n, f) =>
            (pc.says = (type, code) =>
              f({ data: JSON.stringify({ type, ...(code && { error: { code } }) }) })),
          close() {},
        }),
        createOffer: async () => ({ sdp: "v=0 offer" }),
        setLocalDescription: async () => {},
        localDescription: { sdp: "v=0 offer" },
        setRemoteDescription: async () => {},
        // As in Chromium: no level for a muted sound.
        getStats: async () =>
          new Map([
            ["a", { type: "inbound-rtp", kind: "audio", audioLevel: audio.muted ? 0 : level }],
            ["b", { type: "media-source", kind: "audio", audioLevel: own }],
          ]),
        close: () => (pc.closed = true),
        state: (s) => ((pc.connectionState = s), h.connectionstatechange?.()),
        media: () => h.track?.({ streams: [{ remote: true }] }),
      };
      pcs.push(pc);
      return pc;
    },
    request: async (body, signal) => {
      log.push("asked server");
      signal.addEventListener("abort", () => (out.aborted = true));
      if (answer === "never") return new Promise(() => {});
      if (answer) return Response.json(answer.body, { status: answer.status });
      const stream = new ReadableStream({
        start(c) {
          send = (e) => c.enqueue(new TextEncoder().encode(`${JSON.stringify(e)}\n`));
        },
      });
      return new Response(stream);
    },
    onStatus: (s) => out.status.push(s),
    onText: (who, d) => out.text.push([who, d]),
    onUserTurn: (t) => out.turns.push(t),
    onUnanswered: (t) => out.unanswered.push(t),
    onAnswer: (a) => out.answers.push({ ...a }),
    onCrisis: () => out.crisis++,
    onEnd: (end, line) => out.ends.push([end, line]),
    ...more,
  });
  return {
    client,
    out,
    audio,
    mics,
    swaps,
    pcs,
    log,
    silent,
    pass,
    flush,
    loud: (v) => (level = v ? 0.2 : 0),
    /** The user speaks for this long. */
    async speak(ms) {
      own = 0.1;
      await pass(ms);
      own = 0;
      await pass(700);
    },
    async server(e) {
      send(e);
      await flush();
    },
    /** From the tap to "listening". */
    async open(mode) {
      void client.start(mode, { messages: [] });
      await flush();
      send({ t: "answer", sdp: "v=0" });
      send({ t: "ready" });
      await flush();
      pcs[0].media();
      pcs[0].state("connected");
      await flush();
    },
    /** One answer that is heard for two seconds. */
    async reply(text = "Try a short nap.") {
      await this.server({ t: "text", who: "assistant", d: text });
      level = 0.2;
      await pass(2000);
      level = 0;
      await pass(3000);
    },
  };
}
const closedAll = (r) => {
  assert.ok(
    r.mics.every((t) => !t.live),
    "every microphone is stopped",
  );
  assert.ok(
    r.pcs.every((p) => p.closed),
    "the connection is closed",
  );
  assert.equal(r.client.active, false);
  assert.equal(r.audio.srcObject, null);
  assert.equal(r.silent.live, r.pcs.length === 0 && r.silent.live);
};

test("the microphone is asked for inside the tap, before anything that waits", () => {
  const r = rig();
  void r.client.start("tap", {});
  assert.deepEqual(r.log, ["mic asked"]);
  assert.equal(r.client.status, "connecting");
});

test("tap to talk: the microphone closes when the answer begins, and a tap opens it again in the same call", async () => {
  const r = rig();
  await r.open("tap");
  assert.equal(r.client.status, "listening");
  await r.server({ t: "text", who: "user", d: "Can I nap?" });
  await r.server({ t: "text", who: "assistant", d: "Yes, you can: " });
  assert.equal(r.client.status, "speaking");
  assert.deepEqual(
    [r.mics[0].live, r.pcs[0].sending],
    [false, r.silent],
    "silence is sent instead",
  );
  assert.deepEqual(r.out.turns, ["Can I nap?"]);
  await r.reply("twenty minutes.");
  assert.equal(r.client.status, "waiting");
  for (let i = 0; i < 9; i++) {
    await r.client.tap();
    await r.flush();
    assert.equal(r.client.status, "listening");
    assert.equal(r.pcs[0].sending, r.mics.at(-1));
    await r.server({ t: "text", who: "user", d: "And tomorrow?" });
    await r.reply();
    assert.equal(r.client.status, "waiting");
  }
  assert.equal(r.pcs.length, 1, "ten turns, one connection");
  assert.equal(r.mics.filter((t) => t.live).length, 0);
  await r.pass(13_000);
  assert.deepEqual(r.out.ends, [["quiet", null]]);
  closedAll(r);
});

test("hands-free: ten turns with one microphone, no tap, until the user ends it", async () => {
  const r = rig();
  await r.open("handsfree");
  for (let i = 0; i < 10; i++) {
    await r.server({ t: "text", who: "user", d: "Next question." });
    await r.reply();
    assert.equal(r.client.status, "listening", `turn ${i + 1}`);
  }
  assert.deepEqual([r.mics.length, r.mics[0].live], [1, true]);
  await r.client.tap();
  assert.deepEqual(r.out.ends, [["user", null]]);
  assert.ok(r.out.aborted, "the server is told");
  closedAll(r);
});

/** Sound for `ms`, its text `late` after the first sound; how long after its start it is heard. */
async function answer(r, { late, ms = 2700, text = "Try a short nap now." }) {
  let heardAt = null;
  r.loud(true);
  for (let t = 0; t < Math.max(ms, late) + 100; t += 50) {
    if (t === ms) r.loud(false);
    if (t === late) await r.server({ t: "text", who: "assistant", d: text });
    if (t < ms && !r.audio.muted && !r.audio.paused) heardAt ??= t;
    await r.pass(50);
  }
  r.loud(false);
  return heardAt;
}

for (const mode of ["tap", "handsfree"])
  for (const late of [0, 500, 1500])
    test(`${mode}: text ${late} ms after the sound: every answer is heard from its first word`, async () => {
      const r = rig();
      await r.open(mode);
      for (let i = 0; i < 3; i++) {
        if (i && mode === "tap") {
          await r.client.tap();
          await r.flush();
        }
        await r.speak(800);
        await r.server({ t: "text", who: "user", d: "Question?" });
        assert.equal(await answer(r, { late }), 0, `answer ${i + 1}`);
        if (mode === "tap")
          assert.equal(r.mics.at(-1).live, false, "no microphone during the answer");
        await r.pass(1200);
        assert.equal(r.client.status, mode === "tap" ? "waiting" : "listening");
      }
      assert.equal(r.out.turns.length, 3);
      assert.equal(r.out.ends.length, 0);
    });

test("a short sound during the question is not an answer: the microphone stays open", async () => {
  const r = rig();
  await r.open("tap");
  await r.pass(600);
  r.loud(true);
  await r.pass(350);
  r.loud(false);
  await r.pass(500);
  assert.deepEqual([r.client.status, r.mics[0].live], ["listening", true]);
});

test('"mm-hm" during the question is not an answer, with or without its text; a short real answer is', async () => {
  for (const [text, status] of [
    ["Mm-hm.", "listening"],
    ["Uh-huh", "listening"],
    ["Okay, ", "listening"],
    ["Yes.", "speaking"],
  ]) {
    const r = rig();
    await r.open("tap");
    await r.pass(600);
    r.loud(true);
    await r.server({ t: "text", who: "assistant", d: text });
    await r.pass(300);
    r.loud(false);
    await r.pass(500);
    assert.deepEqual([r.client.status, r.mics[0].live], [status, status === "listening"], text);
  }
});

test("the old answer pauses for a second and the service ignores the cancel: the rest stays silent until the user speaks", async () => {
  const r = rig();
  await r.open("tap");
  await r.server({ t: "text", who: "assistant", d: "A long answer" });
  r.loud(true);
  await r.pass(1000);
  await r.client.tap();
  await r.flush();
  for (let i = 0; i < 4; i++) {
    r.loud(false);
    await r.pass(1000);
    r.loud(true);
    for (let t = 0; t < 1000; t += 100) {
      await r.pass(100);
      assert.equal(r.audio.muted, true, `part ${i + 1} of the old answer`);
    }
  }
  assert.deepEqual([r.client.status, r.mics.at(-1).live], ["listening", true]);
  await r.speak(900);
  assert.equal(r.audio.muted, false, "ready for the next answer");
});

test("a service that ignores the cancel and sends more text after a long pause: the old answer stays silent", async () => {
  const r = rig();
  await r.open("tap");
  await r.server({ t: "text", who: "assistant", d: "A long answer" });
  r.loud(true);
  await r.pass(1000);
  await r.client.tap();
  await r.flush();
  r.loud(false);
  await r.pass(3000);
  await r.server({ t: "text", who: "assistant", d: " and here is the second half of it." });
  r.loud(true);
  await r.pass(1500);
  assert.deepEqual([r.audio.muted, r.client.status, r.mics.at(-1).live], [true, "listening", true]);
  r.loud(false);
  await r.speak(900);
  await r.server({ t: "text", who: "user", d: "New question?" });
  assert.equal(await answer(r, { late: 500 }), 0, "the next answer is heard from its first word");
});

for (const late of [0, 500, 1500])
  test(`a second tap into an answer, text ${late} ms late: the old answer is silent, the next is heard from its first word`, async () => {
    const r = rig();
    await r.open("tap");
    await r.server({ t: "text", who: "user", d: "First question?" });
    const old = { t: "text", who: "assistant", d: "A long answer" };
    await r.pass(600);
    r.loud(true);
    if (late === 0) await r.server(old);
    await r.pass(500);
    if (late === 500) await r.server(old);
    await r.pass(500);
    assert.equal(r.client.status, "speaking", "also known from the sound alone");
    await r.client.tap();
    await r.flush();
    for (let t = 0; t < 700; t += 50) {
      assert.equal(r.audio.muted, true, "what is left of the old answer");
      if (late === 1500 && t === 500) await r.server(old);
      await r.pass(50);
    }
    r.loud(false);
    assert.equal(
      r.client.status,
      "listening",
      "late text of the old answer does not close the microphone",
    );
    assert.equal(r.mics.at(-1).live, true);
    await r.speak(800);
    assert.equal(await answer(r, { late }), 0);
    await r.pass(1200);
    assert.equal(r.client.status, "waiting");
  });

test("a tap during the answer silences it at once and listens", async () => {
  const r = rig();
  await r.open("tap");
  await r.server({ t: "text", who: "user", d: "Hello" });
  await r.server({ t: "text", who: "assistant", d: "A long answer" });
  const tap = r.client.tap();
  assert.equal(r.audio.muted, true);
  assert.deepEqual(r.pcs[0].commands, ["response.cancel", "output_audio_buffer.clear"]);
  await tap;
  assert.equal(r.client.status, "listening");
});

test("refused, missing or taken microphone: one plain sentence, nothing left open, and the next tap works", async () => {
  for (const [name, end] of [
    ["NotAllowedError", "mic_denied"],
    ["NotFoundError", "mic_failed"],
  ]) {
    const r = rig({ mic: name });
    await r.client.start("tap", {});
    assert.equal(r.out.ends[0][0], end);
    assert.ok(r.out.ends[0][1].length > 20);
    assert.deepEqual(r.log, ["mic asked"], "the server is not asked");
    closedAll(r);
  }
  const r = rig();
  await r.open("handsfree");
  r.mics[0].muted = true; // a phone call
  r.mics[0].fire("mute");
  await r.pass(2600);
  assert.equal(r.out.ends[0][0], "mic_lost");
  closedAll(r);
  void r.client.start("tap", {});
  assert.equal(r.client.status, "connecting");
});

test("every way a call can end closes the microphone and the connection", async () => {
  for (const [name, act, end] of [
    ["page hidden", (r) => r.client.end("hidden"), "hidden"],
    ["AI permission withdrawn", (r) => r.client.end("consent"), "consent"],
    ["connection lost", (r) => r.pcs[0].state("failed"), "network"],
    ["ended by the server", (r) => r.server({ t: "end", reason: "idle" }), "idle"],
    [
      "minutes over between two answers",
      (r) => r.server({ t: "closing", reason: "minutes" }),
      "minutes",
    ],
    ["nothing said", (r) => r.pass(10_100), "no_speech"],
  ]) {
    const r = rig();
    await r.open("tap");
    await act(r);
    await r.flush();
    assert.equal(r.out.ends.length, 1, name);
    assert.equal(r.out.ends[0][0], end, name);
    closedAll(r);
  }
});

test("a call that never connects ends after 15 seconds", async () => {
  const r = rig();
  void r.client.start("tap", {});
  await r.flush();
  await r.pass(15_100);
  assert.equal(r.out.ends[0][0], "connect");
  closedAll(r);
});

test("typing in a running talk: the same voice answers, and the talk goes on", async () => {
  for (const mode of ["tap", "handsfree"]) {
    const r = rig();
    await r.open(mode);
    const [pc] = r.pcs;
    await r.server({ t: "text", who: "user", d: "Can I nap?" });
    pc.says("response.created");
    await r.reply("Twenty minutes are enough.");
    pc.says("response.done");
    assert.equal(r.client.say("And coffee?"), true, mode);
    assert.deepEqual(pc.commands, ["conversation.item.create", "response.create"]);
    assert.equal(pc.typed.content[0].text, "And coffee?");
    assert.match(pc.typed.id, /^typed_/);
    assert.equal(r.client.status, "thinking");
    // The server passes it on for the crisis rule and the memory; the page shows it already.
    await r.server({ t: "text", who: "user", d: "And coffee?", typed: true });
    pc.says("response.created");
    await r.reply("Not after noon.");
    pc.says("response.done");
    assert.equal(r.client.status, mode === "tap" ? "waiting" : "listening");
    assert.ok(!r.out.text.some((t) => JSON.stringify(t).includes("coffee")));
    assert.match(JSON.stringify(r.out.text), /Not after noon/);
    await r.pass(6000);
    assert.deepEqual([r.out.ends.length, r.out.unanswered.length], [0, 0]);
  }
});

test("typing during an answer: it stops, its rest is not shown as the next one, then the new one is heard", async () => {
  const r = rig();
  await r.open("tap");
  const [pc] = r.pcs;
  await r.server({ t: "text", who: "user", d: "Tell me all about naps." });
  pc.says("response.created");
  await r.server({ t: "text", who: "assistant", d: "Naps are a long story: " });
  r.loud(true);
  await r.pass(1500);
  r.client.say("Just the length, please.");
  assert.deepEqual(pc.commands, [
    "conversation.item.create",
    "output_audio_buffer.clear",
    "response.cancel",
  ]);
  await r.server({ t: "text", who: "assistant", d: "they began long ago" });
  r.loud(false);
  pc.says("response.done");
  assert.equal(pc.commands.at(-1), "response.create");
  pc.says("response.created");
  assert.equal(r.audio.muted, false);
  await r.reply("Twenty minutes.");
  const shown = JSON.stringify(r.out.text);
  assert.doesNotMatch(shown, /long ago/);
  assert.match(shown, /Twenty minutes/);
  assert.equal(r.client.status, "waiting");
});

test("the talk breaks off before a typed message is taken: it is answered in writing, once", async () => {
  for (const [end, again] of [
    ["provider", ["And coffee?"]],
    ["minutes", ["And coffee?"]],
    ["consent", []],
  ]) {
    const r = rig();
    await r.open("tap");
    r.client.say("And coffee?");
    r.client.end(end);
    await r.pass(6000);
    assert.deepEqual(r.out.unanswered, again, end);
    assert.equal(r.out.ends.length, 1);
  }
  // Taken already: its answer has begun.
  const r = rig();
  await r.open("tap");
  r.client.say("And coffee?");
  r.pcs[0].says("response.created");
  r.client.end("provider");
  assert.deepEqual(r.out.unanswered, []);
});

test("typing in the first moment of an answer, before the page has noticed it: it stops too", async () => {
  const r = rig();
  await r.open("tap");
  const [pc] = r.pcs;
  await r.server({ t: "text", who: "user", d: "Tell me all about naps." });
  pc.says("response.created");
  pc.says("response.done"); // made in a moment, and its sound has only begun
  r.loud(true);
  await r.pass(100);
  assert.notEqual(r.client.status, "speaking");
  r.client.say("Just the length, please.");
  assert.ok(pc.commands.includes("output_audio_buffer.clear"));
  // Once a sound is over there is nothing to stop.
  r.loud(false);
  pc.says("output_audio_buffer.cleared");
  pc.says("response.created");
  await r.reply("Twenty minutes.");
  pc.says("response.done");
  pc.says("output_audio_buffer.stopped");
  const before = pc.commands.length;
  r.client.say("Thanks.");
  assert.ok(!pc.commands.slice(before).includes("output_audio_buffer.clear"));
});

test("typing while an answer that is made already is still being spoken: its sound stops first", async () => {
  const r = rig();
  await r.open("tap");
  const [pc] = r.pcs;
  await r.server({ t: "text", who: "user", d: "Tell me all about naps." });
  pc.says("response.created");
  await r.server({ t: "text", who: "assistant", d: "Naps are a long story." });
  r.loud(true);
  pc.says("response.done");
  await r.pass(1000);
  r.client.say("Just the length, please.");
  assert.deepEqual(pc.commands, [
    "conversation.item.create",
    "output_audio_buffer.clear",
    "response.create",
  ]);
});

test("typing in the moment in which the service answers something spoken: asked again after that answer", async () => {
  const r = rig();
  await r.open("handsfree");
  const [pc] = r.pcs;
  r.client.say("And coffee?");
  pc.says("response.created"); // for the spoken words
  pc.says("error", "conversation_already_has_active_response");
  pc.says("response.done");
  assert.deepEqual(
    pc.commands.filter((c) => c === "response.create"),
    ["response.create", "response.create"],
  );
  pc.says("response.created");
  await r.reply("Not after noon.");
  await r.pass(6000);
  assert.deepEqual(r.out.unanswered, []);
});

test("the cancel comes too late, the answer was finished: the typed message is still answered once, and shown", async () => {
  const r = rig();
  await r.open("tap");
  const [pc] = r.pcs;
  await r.server({ t: "text", who: "user", d: "Tell me all about naps." });
  pc.says("response.created");
  await r.server({ t: "text", who: "assistant", d: "Naps are a long story." });
  r.client.say("Just the length, please.");
  pc.says("response.done");
  pc.says("error", "response_cancel_not_active");
  pc.says("response.created");
  await r.reply("Twenty minutes.");
  pc.says("response.done");
  await r.pass(6000);
  assert.equal(pc.commands.filter((c) => c === "response.create").length, 1);
  assert.match(JSON.stringify(r.out.text), /Twenty minutes/);
  assert.deepEqual(r.out.unanswered, []);
});

test("typing while it connects, or a service that does not take it: the page answers as text, nothing hangs", async () => {
  const r = rig();
  void r.client.start("tap", {});
  await r.flush();
  assert.equal(r.client.say("Hello?"), false);
  r.client.end();

  const s = rig();
  await s.open("handsfree");
  assert.equal(s.client.say("Hello?"), true);
  await s.pass(5100);
  assert.deepEqual(s.out.unanswered, ["Hello?"]);
  assert.deepEqual(s.out.ends, [["user", null]]);
  closedAll(s);
});

test("leaving while the microphone question is open: the late microphone is closed again", async () => {
  const r = rig();
  void r.client.start("tap", {});
  r.client.end("hidden");
  await r.flush();
  closedAll(r);
  assert.ok(!r.log.includes("asked server"));
});

test("the time runs out during an answer: the answer is finished, then the call ends", async () => {
  const r = rig();
  await r.open("handsfree");
  await r.server({ t: "text", who: "user", d: "Hello" });
  await r.server({ t: "text", who: "assistant", d: "A long answer" });
  r.loud(true);
  await r.server({ t: "closing", reason: "budget" });
  await r.pass(3000);
  assert.equal(r.out.ends.length, 0);
  assert.equal(r.audio.paused, false);
  assert.equal(r.mics[0].live, false, "but the user is not listened to any more");
  r.loud(false);
  await r.pass(3000);
  assert.equal(r.out.ends[0][0], "budget");
  closedAll(r);
});

test("crisis: the answer falls silent, the page shows its own help, no sentence of the call is an action", async () => {
  const r = rig();
  await r.open("handsfree");
  await r.server({ t: "text", who: "user", d: "I want to" });
  await r.server({ t: "crisis" });
  assert.equal(r.out.crisis, 1);
  assert.equal(r.audio.muted, true);
  assert.deepEqual(r.out.ends, [["crisis", null]]);
  assert.deepEqual(r.out.turns, []);
  closedAll(r);
});

test("voice replies off or quiet hours: the answer is shown, not heard", async () => {
  const r = rig({ quiet: true });
  await r.open("tap");
  await r.server({ t: "text", who: "assistant", d: "Good evening." });
  assert.equal(r.client.status, "speaking");
  assert.equal(r.audio.muted, true);
  assert.deepEqual(r.out.text, [["assistant", "Good evening."]]);
});

test("refusals of the server are told in one plain sentence without a sale, and tell the page how to go on", async () => {
  for (const [status, body, end, say] of [
    [
      429,
      { code: "live_voice_minutes", error: "Your live voice minutes are used up." },
      "minutes",
      /used up/,
    ],
    [
      429,
      { code: "live_voice_budget", error: "The $1.00 for voice tests is used up." },
      "budget",
      /voice tests/,
    ],
    [503, { code: "live_voice_off" }, "off", /usual voice/],
    [
      502,
      { code: "live_voice_refused", error: "The live voice isn't available." },
      "off",
      /isn't available/,
    ],
    [503, { code: "ai_budget_unavailable", error: "raw text" }, "off", /usual voice/],
    [
      403,
      { code: "premium_required", error: "Your free 24 hours are over." },
      "refused",
      /24 hours are over/,
    ],
    [403, { code: "ai_consent_required" }, "refused", /permission to use AI/],
    [429, { code: "rate_limited" }, "refused", /wait a moment/],
  ]) {
    const r = rig({ answer: { status, body } });
    await r.client.start("tap", {});
    await r.flush();
    assert.equal(r.out.ends[0][0], end);
    assert.match(r.out.ends[0][1], say);
    closedAll(r);
  }
});

test("time to answer the iPhone's microphone question is not counted as connecting", async () => {
  const r = rig({ micAfter: 40_000 });
  void r.client.start("tap", {});
  await r.pass(39_000);
  assert.equal(r.client.status, "connecting");
  await r.pass(2000);
  assert.ok(r.log.includes("asked server"));
  assert.equal(r.out.ends.length, 0);
});

test("the numbers of an answer: time from the user's last word to the first sound, length, completeness", async () => {
  const r = rig();
  await r.open("handsfree");
  await r.speak(1500); // then 700 ms of quiet
  await r.server({ t: "text", who: "user", d: "Question?" });
  await r.pass(600);
  await answer(r, { late: 500, ms: 2700, text: "Try a short nap now, then dim the lights." });
  await r.pass(1200);
  await r.speak(600);
  await answer(r, { late: 0, ms: 600, text: "This answer was cut in the middle of its" });
  await r.pass(1200);
  assert.equal(r.out.answers.length, 2);
  const [a, b] = r.out.answers;
  assert.ok(Math.abs(a.firstSoundMs - 1300) <= 200, `${a.firstSoundMs}`);
  assert.ok(Math.abs(a.heardMs - 2700) <= 200, `${a.heardMs}`);
  assert.deepEqual([a.chars, a.complete, b.complete], [41, true, false]);
  // The first answer on an iPhone: 198 characters in 8.85 s, heard to its end.
  await r.speak(600);
  await r.server({ t: "text", who: "user", d: "And today?" });
  await answer(r, { late: 0, ms: 8850, text: `${"Nap at three. ".repeat(14)}Ok.` });
  await r.pass(1200);
  assert.equal(r.out.answers[2].complete, true);
});

test("an answer with a pause of two seconds goes on: the call does not end in its second half", async () => {
  const r = rig();
  await r.open("tap");
  await r.server({ t: "text", who: "user", d: "What helps me sleep?" });
  await r.server({ t: "text", who: "assistant", d: "First the light, then the coffee." });
  r.loud(true);
  await r.pass(3000);
  r.loud(false);
  await r.pass(2000);
  r.loud(true);
  await r.pass(1000);
  assert.equal(r.client.status, "speaking");
  await r.pass(15_000);
  assert.deepEqual(r.out.ends, [], "keepOpen is 12 seconds");
  r.loud(false);
  await r.pass(2000);
  assert.equal(r.client.status, "waiting");
});

test("the phone pauses the sound because the microphone has just closed: the answer goes on", async () => {
  const r = rig();
  await r.open("tap");
  await r.server({ t: "text", who: "user", d: "When should I nap?" });
  await r.server({ t: "text", who: "assistant", d: "A long answer" });
  r.loud(true);
  await r.pass(500);
  r.audio.pause();
  await r.pass(500);
  assert.equal(r.audio.paused, false);
  assert.deepEqual(r.out.ends, []);
});

test("the phone pauses the sound later (headphones taken off): the answer stops and does not come from the speaker", async () => {
  for (const mode of ["tap", "handsfree"]) {
    const r = rig();
    await r.open(mode);
    await r.server({ t: "text", who: "user", d: "When should I nap?" });
    await r.server({ t: "text", who: "assistant", d: "A long answer" });
    r.loud(true);
    await r.pass(4000);
    let again = 0;
    const play = r.audio.play;
    r.audio.play = () => (again++, play());
    r.audio.pause();
    await r.pass(1000);
    assert.equal(again, 0, mode);
    assert.equal(r.out.ends[0]?.[0], "sound", mode);
    assert.match(r.out.ends[0][1], /sound was interrupted/);
    closedAll(r);
  }
});

test("headphones that disappear are noticed also when the phone does not pause the sound; new ones are fine", async () => {
  const { watchHeadphones } = makeLoader()("src/lib/live/headphones.ts");
  let changed;
  let off = false;
  let list = ["audioinput", "videoinput"];
  const media = {
    enumerateDevices: async () => list.map((kind) => ({ kind })),
    addEventListener: (_n, f) => (changed = f),
    removeEventListener: () => (off = true),
  };
  const wait = () => new Promise((r) => setImmediate(r));
  let lost = 0;
  const w = watchHeadphones(media, () => lost++);
  await w.look();
  list = ["audioinput", "audioinput", "videoinput"];
  changed();
  await wait();
  assert.equal(lost, 0, "put on");
  list = ["audioinput", "audioinput"];
  changed();
  await wait();
  assert.equal(lost, 0, "a camera is not a headphone");
  list = ["audioinput"];
  changed();
  await wait();
  assert.equal(lost, 1, "taken off");
  w.stop();
  assert.ok(off);
  await watchHeadphones(undefined, () => lost++).look(); // a browser without it
  assert.match(
    read("src/lib/live/useLiveVoice.ts"),
    /watchHeadphones\(navigator\.mediaDevices, \(\) => client\.end\("sound"\)\)/,
  );
});

test("the page around it: ends on leaving, gives the audio session back, asks AI permission first, stores numbers only", () => {
  const hook = read("src/lib/live/useLiveVoice.ts");
  assert.match(
    hook,
    /"visibilitychange"[\s\S]*"pagehide"[\s\S]*leave\(\);\s*leavePlaybackSession\(\);/,
  );
  assert.match(hook, /onEnd:[\s\S]{0,200}silence\?\.release\(\);\s*microphoneReleased\(\);/);
  const body = hook.slice(
    hook.indexOf("reports().add(user, {"),
    hook.indexOf("});", hook.indexOf("reports().add(user, {")),
  );
  assert.deepEqual(
    [...body.matchAll(/^\s+(\w+)[,:]/gm)].map((m) => m[1]),
    [
      ...["call", "page", "engine", "mode", "end", "idle", "tries"],
      ...["connectMs", "steps", "server", "heldMs", "turns"],
    ],
  );
  // Its end is told in the same moment, however the call ended, and the server's answer is not needed for it.
  assert.match(hook, /call: \(callId = crypto\.randomUUID\(\)\),/);
  assert.match(hook, /microphoneWanted\(\);\s*mixer\.pauseForCall\(\);/);
  assert.match(
    hook,
    /microphoneReleased\(\);\s*void mixer\.resumeAfterCall\(\);\s*report\(end, idle\);/,
  );
  assert.match(hook, /await fetch\("\/api\/live", \{\s*method: "PUT",\s*keepalive: true,/);
  assert.match(
    read("src/routes/api/live.ts"),
    /await endReportedCall\([\s\S]*return saveCheckResult\(/,
  );
  const page = read("src/components/companion/LiveCompanion.tsx");
  assert.match(page, /if \(end !== "mic_denied"\) setPaused\(line\);/);
  const tap = page.slice(page.indexOf("async function handleMicTap("));
  const order = [
    'access?.state === "none"',
    'getAIConsentState().status !== "granted"',
    "live.start(",
  ].map((s) => tap.indexOf(s));
  assert.ok(order[0] > 0 && order[0] < order[1] && order[1] < order[2]);
  assert.match(
    page,
    /if \(!localPrefs\.actionSuggestionsEnabled \|\| hasCrisisCue\(said\)\) return;/,
  );
  assert.match(page, /<audio ref=\{live\.audioElement\} playsInline/);
  // One voice, chosen by the owner; a remembered choice on the phone does not matter.
  for (const src of [page, hook, read("src/routes/api/live.ts")])
    assert.doesNotMatch(src, /Voice [AB]\b|testVoice|x-live-engine|"gateway"/);
  // Why a talk is over is said at the microphone, never in a message over the page.
  assert.doesNotMatch(page.slice(page.indexOf("onEnd: ("), page.indexOf("quiet: ()")), /toast/);
  assert.match(page, /if \(!crisis && live\.say\(text\)\) return;\s*live\.end\(\);/);
});

test("the live voice is on for everyone, and page and server ask the same rule", async () => {
  const access = (role) =>
    makeLoader({
      "@/lib/api/lab-gate.server": { requireLabAccess: async () => (role ? null : {}) },
    })("src/lib/live/live-access.server.ts");
  assert.equal(access(false).LIVE_VOICE_OPEN, true);
  assert.equal((await access(false).mayUseLiveVoice({})).allowed, true);
  assert.match(
    read("src/lib/ai/consent.ts"),
    /In a live voice conversation, and when Google Gemini is not available, also the same data as listed for Google Gemini/,
  );
  assert.equal((await access(true).mayUseLiveVoice({})).allowed, true);
  const route = read("src/routes/api/live.ts");
  // The start is prepared while the rule is being asked; what is not allowed is refused in startLiveCall.
  assert.match(
    route,
    /const entered = verifyUser\(request, userId,[^;]*;\s*const started = startLiveCall\(request, userId, \{ engine: LIVE_ENGINE, entered, ahead \}\);/,
  );
  const verify = (roles, real = USER) =>
    makeLoader(
      {
        "@/lib/api/auth.server": {
          requireUser: async () => (real ? { userId: real } : { response: "401" }),
        },
      },
      { Response },
    )("src/lib/live/live-access.server.ts").verifyUser({}, USER, {
      rpc: async (_n, { _role, _user_id }) => ({
        data: _user_id === USER && roles.includes(_role),
      }),
    });
  assert.deepEqual(
    [(await verify(["tester"])).test, (await verify(["admin"])).test, (await verify([])).test],
    [true, true, false],
  );
  assert.equal(await verify(["tester"], null), "401");
  assert.equal(
    (await verify(["tester"], "somebody else")).status,
    401,
    "the token of this account",
  );
  const { claimedUser } = makeLoader(
    {},
    { atob, process: { env: { SUPABASE_URL: "https://x.test" } } },
  )("src/lib/live/live-access.server.ts");
  const bearer = (t) => ({
    headers: new Headers(t === null ? {} : { authorization: `Bearer ${t}` }),
  });
  const token = (o) => `x.${Buffer.from(JSON.stringify(o)).toString("base64url")}.y`;
  const good = { sub: USER, exp: 9e9, iss: "https://x.test/auth/v1" };
  const ahead = (o) => {
    const c = claimedUser(bearer(token({ ...good, ...o })));
    return c.userId === USER && c.ahead;
  };
  assert.deepEqual(
    [ahead({}), ahead({ exp: 1 }), ahead({ exp: undefined }), ahead({ iss: "https://y.test" })],
    [true, false, false, false],
    "nothing is read ahead for an old token or somebody else's",
  );
  for (const bad of [null, "x", "x.y.z", token({ sub: "a" }), token({})])
    assert.equal(claimedUser(bearer(bad)), null);
  assert.match(
    read("src/lib/live/live-access.functions.ts"),
    /requireSupabaseAuth[\s\S]*mayUseLiveVoice\(request\)\)\.allowed/,
  );
  // The answer is kept per account on the device; somebody who has touched the page keeps it for this visit.
  const page = read("src/routes/companion.tsx");
  assert.match(page, /localStorage\.getItem\(LIVE_BEFORE\) === user/);
  assert.match(page, /if \(!touched\) setLive\(on\);/);
  // The recorder of that page does not know the new audio session.
  for (const f of [
    "src/lib/companion/speak.ts",
    "src/lib/voice/useMicRecorder.ts",
    "src/lib/voice/useCompanionMic.ts",
  ])
    assert.doesNotMatch(read(f), /audio-session/, f);
});

test("no live talk is possible any more: the usual voice goes on with the same conversation, never typing only", () => {
  const { USUAL_VOICE_AFTER, VOICE_LINES } = makeLoader()("src/lib/live/live-lines.ts");
  for (const end of ["minutes", "budget", "off", "provider", "connect"]) {
    assert.ok(USUAL_VOICE_AFTER.has(end), end);
    assert.match(VOICE_LINES[end], /Tap the mic and we go on with the usual voice\./, end);
  }
  const page = read("src/components/companion/LiveCompanion.tsx");
  assert.match(page, /if \(!USUAL_VOICE_AFTER\.has\(end\)\) return;/);
  // Nothing that was typed is lost: neither the half-written message nor one that nobody has answered.
  assert.match(page, /onUsualVoice\(\{ messages, line, draft: input, send \}\);/);
  const old = read("src/routes/companion.tsx");
  assert.match(old, /if \(usual \|\| !live\) return <CompanionPage key=/);
  assert.match(old, /useState<Msg\[\]>\(from\?\.messages \?\? \[\]\)/);
  assert.match(old, /handover \? \(\s*handover/);
  assert.match(old, /useState\(from\?\.draft \?\? ""\)/);
  assert.match(old, /useRef\(from\?\.send \?\? null\)[\s\S]{0,300}handleSend\(undefined, text\)/);
});

// ── a fast start ────────────────────────────────────────────────────────────

/** Words kept on the device, as held-speech.ts does it with a real microphone. */
const holding = () => {
  const h = { made: 0, spoken: false, released: 0, opened: 0 };
  h.hold = (_mic, onRecording) => {
    h.made++;
    onRecording();
    return {
      track: "kept words",
      spoke: () => h.spoken,
      lagMs: () => 900,
      quietMs: () => 600,
      open: (done) => (h.opened++, (h.done = done)),
      release: () => h.released++,
    };
  };
  return h;
};

test("prepared before the tap: no microphone, no server; then the tap asks the server at once", async () => {
  const r = rig({ micAfter: 800, more: { micKnown: () => true } });
  r.client.prepare();
  await r.flush();
  assert.deepEqual([r.log, r.pcs.length, r.client.active], [[], 1, false]);
  void r.client.start("handsfree", {});
  await r.flush();
  assert.deepEqual(r.log, ["mic asked", "asked server"], "it does not wait for the microphone");
  assert.equal(r.pcs.length, 1, "the prepared half is used");
  await r.server({ t: "answer", sdp: "v=0" });
  await r.server({ t: "ready" });
  r.pcs[0].state("connected");
  await r.flush();
  assert.equal(r.client.status, "connecting", "never listening without a microphone");
  await r.pass(800);
  assert.equal(r.client.status, "listening");
  assert.equal(r.pcs[0].sending, r.mics[0]);
});

test("an iPhone that has never been asked for the microphone: the server is asked only after the answer", async () => {
  const r = rig({ micAfter: 3000, more: { micKnown: () => false } });
  r.client.prepare();
  void r.client.start("tap", {});
  await r.pass(2900);
  assert.deepEqual(r.log, ["mic asked"]);
  await r.pass(200);
  assert.deepEqual(r.log, ["mic asked", "asked server"]);
});

test("words said while it connects are sent first, then the microphone itself", async () => {
  const h = holding();
  const steps = [];
  const r = rig({ more: { hold: h.hold, onStep: (s) => steps.push(s) } });
  h.spoken = true;
  await r.open("handsfree");
  assert.deepEqual([r.pcs[0].sending, h.opened], ["kept words", 1]);
  h.done();
  await r.flush();
  assert.deepEqual([r.pcs[0].sending, h.released], [r.mics[0], 1]);
  assert.deepEqual(steps, ["mic", "recording", "sent", "head", "answer", "ready", "media", "live"]);

  // "I have finished" while they are still being sent: they are sent to the end.
  const h2 = holding();
  h2.spoken = true;
  const t = rig({ more: { hold: h2.hold } });
  await t.open("tap");
  await t.pass(1100);
  await t.client.tap();
  assert.deepEqual([t.mics[0].live, t.pcs[0].sending, h2.released], [false, "kept words", 0]);
  h2.done();
  await t.flush();
  assert.deepEqual([t.pcs[0].sending, h2.released], [t.silent, 1]);
});

test("tap to talk: a short word is answered while the question is still being sent: the question arrives", async () => {
  const h = holding();
  h.spoken = true;
  const r = rig({ more: { hold: h.hold } });
  await r.open("tap");
  await r.server({ t: "text", who: "user", d: "Hi." });
  await r.server({ t: "text", who: "assistant", d: "Hello, how can I help?" });
  assert.equal(r.client.status, "speaking");
  // Perhaps still in the middle of it: the microphone closes when the question is over.
  assert.deepEqual([r.mics[0].live, r.pcs[0].sending, h.released], [true, "kept words", 0]);
  await r.pass(3000);
  h.done();
  await r.flush();
  assert.deepEqual([r.mics[0].live, r.pcs[0].sending, h.released], [false, r.silent, 1]);
  await r.server({ t: "text", who: "user", d: "How long should I nap?" });
  await r.reply("Twenty minutes is enough.");
  assert.deepEqual(
    r.out.text.map(([who]) => who),
    ["user", "assistant", "user", "assistant"],
  );
  assert.deepEqual(r.out.turns, ["Hi.", "How long should I nap?"]);
  assert.equal(r.audio.muted, false, "the second answer is heard");
  assert.ok(r.out.answers.at(-1).heardMs >= 1500);
  assert.equal(r.client.status, "waiting");
  await r.pass(13_000);
  closedAll(r);
});

test("tap to talk: a noise that does not end keeps the microphone open for ten seconds, and a tap talks over the answer", async () => {
  const begin = async () => {
    const h = holding();
    h.spoken = true;
    const r = rig({ more: { hold: h.hold } });
    await r.open("tap");
    await r.server({ t: "text", who: "user", d: "Hi." });
    await r.server({ t: "text", who: "assistant", d: "Hello, how can I help?" });
    return r;
  };
  const r = await begin();
  await r.pass(10_100);
  assert.equal(r.mics[0].live, false);
  const t = await begin();
  await t.client.tap();
  await t.flush();
  assert.deepEqual([t.client.status, t.mics.map((m) => m.live)], ["listening", [false, true]]);
  assert.equal(t.pcs[0].sending, t.mics[1]);
});

test("tap to talk: only a cough was kept: the microphone closes as when nobody has spoken", async () => {
  const h = holding();
  h.spoken = true;
  const r = rig({ more: { hold: h.hold } });
  await r.open("tap");
  h.done();
  await r.pass(10_100);
  assert.equal(r.out.ends[0][0], "no_speech");
  closedAll(r);
});

test("a connection that fails is made once more, with the same microphone and the same words", async () => {
  for (const fail of [
    (r) => r.pcs[0].state("failed"),
    (r) => r.server({ t: "end", reason: "provider" }),
  ]) {
    const h = holding();
    h.spoken = true;
    const again = [];
    let id = 0;
    const r = rig({ more: { hold: h.hold, retries: 1, onRetry: (e) => again.push(e) } });
    void r.client.start("handsfree", () => ({ call: ++id }));
    await r.flush();
    await fail(r);
    await r.flush();
    assert.deepEqual([again.length, r.pcs.length, r.out.ends.length], [1, 2, 0]);
    assert.deepEqual([r.mics.length, h.made, h.released, id], [1, 1, 0, 2]);
    assert.equal(r.pcs[0].closed, true);
    assert.equal(r.client.status, "connecting");
    await r.server({ t: "answer", sdp: "v=0" });
    await r.server({ t: "ready" });
    r.pcs[1].state("connected");
    await r.flush();
    assert.deepEqual([r.client.status, r.pcs[1].sending], ["listening", "kept words"]);
    r.client.end();
    closedAll(r);
  }
});

test("a second failure ends it: it says plainly that the words were not heard", async () => {
  const h = holding();
  h.spoken = true;
  const r = rig({ more: { hold: h.hold, retries: 1 } });
  void r.client.start("handsfree", {});
  await r.flush();
  r.pcs[0].state("failed");
  await r.flush();
  await r.server({ t: "end", reason: "provider" });
  assert.equal(r.pcs.length, 2, "once more, not for ever");
  assert.equal(r.out.ends[0][0], "provider");
  assert.match(r.out.ends[0][1], /didn't hear you.*usual voice/);
  closedAll(r);
  // After an unknown result the user decides: each try may have made a call that costs money.
  const unknown = { code: "live_voice_refused", error: "The voice service refused (502)." };
  for (const [name, answer, pcs] of [
    ["nobody answers", "never", 1],
    ["the server does not know", { status: 502, body: { ...unknown, retryable: false } }, 1],
    ["the hosting answers", { status: 502, body: {} }, 1],
    ["certainly refused", { status: 502, body: { ...unknown, retryable: true } }, 2],
  ]) {
    const u = rig({ answer, more: { retries: 1 } });
    void u.client.start("handsfree", {});
    await u.flush();
    await u.pass(15_100);
    assert.deepEqual([u.pcs.length, u.out.ends.length], [pcs, 1], name);
    assert.ok(u.out.ends[0][1].length > 20, name);
    closedAll(u);
  }
  // What the server has decided is not asked again.
  const no = rig({
    answer: { status: 429, body: { code: "live_voice_minutes", error: "Used up." } },
    more: { retries: 1 },
  });
  await no.client.start("handsfree", {});
  assert.deepEqual([no.pcs.length, no.out.ends], [1, [["minutes", "Used up."]]]);
});

test("connected sound that never comes is noticed within five seconds, not at the end of all patience", async () => {
  const r = rig({ more: { retries: 1 } });
  void r.client.start("handsfree", {});
  await r.flush();
  await r.server({ t: "answer", sdp: "v=0" });
  await r.server({ t: "ready" });
  await r.pass(5100);
  assert.equal(r.pcs.length, 2);
});

test("impatient taps neither end nor restart the start; Cancel does, at once", async () => {
  const r = rig({ more: { retries: 1 } });
  void r.client.start("handsfree", {});
  await r.flush();
  for (let i = 0; i < 5; i++) {
    await r.client.tap();
    await r.pass(200);
  }
  assert.deepEqual([r.client.status, r.pcs.length, r.out.ends.length], ["connecting", 1, 0]);
  await r.server({ t: "answer", sdp: "v=0" });
  await r.server({ t: "ready" });
  r.pcs[0].state("connected");
  await r.flush();
  await r.client.tap(); // meant for the wait that has just ended
  assert.equal(r.client.status, "listening");
  await r.pass(1100);
  await r.client.tap();
  assert.deepEqual(r.out.ends, [["user", null]]);

  const c = rig({ more: { retries: 1 } });
  void c.client.start("handsfree", {});
  await c.flush();
  c.client.end();
  assert.deepEqual([c.out.ends, c.out.aborted, c.pcs.length], [[["user", null]], true, 1]);
  closedAll(c);
});

test("twenty talks one after the other, each prepared: nothing is left over", async () => {
  const h = holding();
  const r = rig({ more: { hold: h.hold, retries: 1, micKnown: () => true } });
  for (let i = 0; i < 20; i++) {
    r.client.prepare();
    await r.flush();
    void r.client.start("handsfree", {});
    await r.flush();
    await r.server({ t: "answer", sdp: "v=0" });
    await r.server({ t: "ready" });
    r.pcs.at(-1).state("connected");
    await r.flush();
    assert.equal(r.client.status, "listening", `talk ${i + 1}`);
    await r.server({ t: "text", who: "user", d: "Can I nap?" });
    await r.reply();
    await r.client.tap();
    assert.equal(r.client.active, false);
  }
  assert.deepEqual([r.pcs.length, r.mics.length, h.released], [20, 20, 20]);
  closedAll(r);
});

/** A microphone whose sound begins when the test says so. */
const ears = () => {
  const e = { on: [] };
  e.hears = (mic, onSound) => {
    e.on.push(onSound);
    return () => {};
  };
  return e;
};
const connected = async (r, n = 0) => {
  await r.server({ t: "answer", sdp: "v=0" });
  await r.server({ t: "ready" });
  r.pcs[n].state("connected");
  await r.flush();
};

test("listening is said only when sound comes from the microphone and goes out", async () => {
  const e = ears();
  const silent = [];
  const r = rig({ more: { hears: e.hears, retries: 1, onMic: (s) => silent.push(s) } });
  void r.client.start("handsfree", {});
  await r.flush();
  await connected(r);
  await r.pass(1000);
  assert.equal(r.client.status, "connecting", "zeros first, as on an iPhone that has just begun");
  assert.deepEqual(silent, []);
  e.on[0]();
  await r.flush();
  assert.equal(r.client.status, "listening");
  assert.deepEqual([r.mics.length, r.pcs.length, r.pcs[0].sending], [1, 1, r.mics[0]]);
  r.client.end();
  closedAll(r);
});

test("nothing but zeros: it waits and opens the microphone once more; broken is said only of a muted one", async () => {
  const e = ears();
  const silent = [];
  const make = () => rig({ more: { hears: e.hears, retries: 1, onMic: (s) => silent.push(s) } });
  const begin = async (mode, muted) => {
    const r = make();
    void r.client.start(mode, {});
    await r.flush();
    await connected(r);
    await r.pass(1600);
    assert.equal(silent.at(-1), "waiting");
    await r.pass(1500);
    assert.deepEqual(
      r.mics.map((m) => m.live),
      [false, true],
    );
    r.mics[1].muted = muted;
    assert.equal(r.client.status, "connecting", "never listening");
    return r;
  };
  const r = await begin("handsfree", true);
  await r.pass(5100);
  assert.equal(r.out.ends[0][0], "mic_failed");
  assert.match(r.out.ends[0][1], /No sound is coming from your microphone.*type your message/);
  assert.deepEqual([r.mics.length, r.pcs.length], [2, 1], "once, not for ever");
  closedAll(r);

  // The phone does not call it muted: somebody just says nothing. The usual limits for silence hold.
  const quiet = await begin("tap", false);
  await quiet.pass(5100);
  assert.equal(quiet.out.ends.length, 0);
  await quiet.pass(2000);
  assert.deepEqual(quiet.out.ends, [
    ["no_speech", "I didn't hear anything. Tap the mic and try again."],
  ]);
  closedAll(quiet);
  // Text that comes at once belongs to the turn before; it proves nothing about this microphone.
  const soon = await begin("handsfree", false);
  await soon.server({ t: "text", who: "user", d: "Late words" });
  assert.notEqual(silent.at(-1), "hearing");
  soon.client.end();
  // Only the page hears nothing: the voice service does, and that is enough.
  const deaf = await begin("handsfree", false);
  assert.equal(deaf.pcs[0].sending, deaf.mics[1]);
  await deaf.pass(1600);
  await deaf.server({ t: "text", who: "user", d: "Can I nap?" });
  assert.equal(deaf.client.status, "listening");
  await deaf.pass(20_000);
  assert.deepEqual([deaf.out.ends.length, silent.at(-1)], [0, "hearing"]);
  deaf.client.end();
  closedAll(deaf);
  const free = await begin("handsfree", false);
  await free.pass(12_000);
  assert.equal(silent.at(-1), "nothing", "the page says what else can be done");
  await free.client.tap(); // and that it does: the microphone is opened anew, in the same talk
  assert.deepEqual([free.mics.length, free.mics[2].live, silent.at(-1)], [3, true, "waiting"]);
  assert.deepEqual([free.client.status, free.pcs.length], ["connecting", 1]);
  await free.pass(12_000);
  assert.equal(silent.at(-1), "nothing", "and again");
  assert.deepEqual([free.client.status, free.out.ends.length], ["connecting", 0]);
  await free.server({ t: "end", reason: "idle" }); // the server's limit
  closedAll(free);

  // The second one works.
  e.on.length = 0;
  const t = make();
  void t.client.start("handsfree", {});
  await t.flush();
  await connected(t);
  await t.pass(3100);
  e.on[1]();
  await t.flush();
  assert.deepEqual([t.client.status, t.pcs[0].sending], ["listening", t.mics[1]]);
  assert.equal(silent.at(-1), "hearing");

  // Talk again in the same call: the same rule.
  const a = make();
  e.on.length = 0;
  void a.client.start("tap", {});
  await a.flush();
  e.on[0]();
  await connected(a);
  await a.server({ t: "text", who: "user", d: "Can I nap?" });
  await a.reply();
  assert.equal(a.client.status, "waiting");
  void a.client.tap();
  await a.flush();
  assert.notEqual(a.client.status, "listening");
  e.on[1]();
  await a.flush();
  assert.equal(a.client.status, "listening");
});

test("the microphone cannot be put on the connection: tried again, then another connection, then said", async () => {
  const more = { hears: ears().hears, retries: 1, micKnown: () => true };
  const start = async (fail) => {
    const h = holding();
    const r = rig({ more: { ...more, hold: h.hold } });
    r.client.prepare();
    await r.flush();
    r.swaps.fail = fail;
    void r.client.start("handsfree", {});
    await r.flush();
    return [r, h];
  };
  const [once] = await start(1);
  await connected(once);
  assert.deepEqual([once.client.status, once.pcs.length], ["listening", 1]);

  const [twice] = await start(4);
  assert.equal(twice.pcs.length, 2, "the prepared connection is given up for a new one");
  await connected(twice, 1);
  assert.equal(twice.client.status, "listening");

  // From the kept words to the microphone itself: when that fails, the sound goes on the way it came.
  const [kept, h] = await start(0);
  h.spoken = true;
  await connected(kept);
  kept.swaps.fail = 2;
  h.done();
  await kept.flush();
  assert.deepEqual(
    [kept.pcs[0].sending, h.released, kept.client.status],
    ["kept words", 0, "listening"],
  );
  kept.client.end();
  assert.equal(h.released, 1);
  closedAll(kept);

  // Talk again: no other connection can help in the middle of a talk.
  const t = rig({ more: { retries: 1 } });
  await t.open("tap");
  await t.server({ t: "text", who: "user", d: "Can I nap?" });
  await t.reply();
  t.swaps.fail = 9;
  await t.client.tap();
  await t.flush();
  assert.deepEqual(
    t.out.ends.map(([e]) => e),
    ["mic_failed"],
  );
  closedAll(t);
});

test("the page's own sound stands still, as after a phone call: a working microphone is used all the same", async () => {
  for (const [name, wakes, on] of [
    ["it wakes up", true, true],
    ["it does not", false, false],
  ]) {
    let running = false;
    const h = holding();
    const silent = [];
    let heard;
    const hold = (mic, onRecording) => {
      heard = onRecording;
      return h.hold(mic, () => {});
    };
    const r = rig({
      more: {
        hold,
        listens: () => running,
        wake: async () => (running = wakes),
        onMic: (x) => silent.push(x),
      },
    });
    void r.client.start("handsfree", {});
    await r.flush();
    await connected(r);
    if (on) {
      assert.equal(r.client.status, "connecting", name);
      heard();
      await r.flush();
    }
    assert.equal(r.client.status, "listening", name);
    assert.equal(r.pcs[0].sending, r.mics[0], name);
    assert.equal(r.out.ends.length, 0);
    if (!on) {
      // An open track is no proof: the talk goes on, and the page says neither "listening" nor "broken".
      assert.deepEqual(silent, ["waiting"]);
      await r.pass(10_100);
      assert.deepEqual([silent.at(-1), r.client.status], ["nothing", "listening"]);
      // A typed question is answered, and the talk listens again: that is no proof either.
      assert.equal(r.client.say("And coffee?"), true);
      assert.equal(silent.at(-1), "off");
      r.pcs[0].says("response.created");
      await r.server({ t: "text", who: "user", d: "And coffee?", typed: true });
      await r.reply("Two hours before bed is early enough.");
      r.pcs[0].says("response.done");
      assert.deepEqual([r.client.status, silent.at(-1)], ["listening", "waiting"]);
      await r.pass(10_100);
      assert.equal(silent.at(-1), "nothing");
      await r.client.tap(); // tries again, and does not end the talk
      assert.deepEqual([r.out.ends.length, r.mics.length, silent.at(-1)], [0, 2, "waiting"]);
      assert.equal(r.pcs[0].sending, r.mics[1]);
      await r.speak(300); // the connection measures a level
      assert.equal(silent.at(-1), "hearing");
      assert.equal(silent.filter((x) => x === "hearing").length, 1);
    }
    r.client.end();
    closedAll(r);
  }
  // It stops while the kept words are being sent: the microphone goes on by itself.
  let running = true;
  const h = holding();
  h.spoken = true;
  const r = rig({ more: { hold: h.hold, listens: () => running } });
  await r.open("handsfree");
  assert.equal(r.pcs[0].sending, "kept words");
  running = false;
  await r.pass(200);
  assert.equal(r.pcs[0].sending, r.mics[0]);
});

test("the microphone is asked for twice, or not wanted any more when it comes: never two, none is left on", async () => {
  const again = async () => {
    const r = rig({ micAfter: 300 });
    void r.client.start("tap", {});
    await r.pass(300);
    await connected(r);
    await r.server({ t: "text", who: "user", d: "Can I nap?" });
    await r.reply();
    assert.equal(r.client.status, "waiting");
    void r.client.tap();
    await r.flush();
    return r;
  };
  const live = (r) => r.mics.filter((m) => m.live).length;
  const twice = await again();
  void twice.client.tap();
  await twice.pass(1000);
  assert.deepEqual([twice.mics.length, live(twice), twice.client.status], [2, 1, "listening"]);
  twice.client.end();
  assert.equal(live(twice), 0);
  for (const [name, meanwhile] of [
    ["ended", (r) => r.client.end()],
    ["typed", (r) => assert.equal(r.client.say("And coffee?"), true)],
    ["the talk is closing", (r) => r.server({ t: "closing", reason: "minutes" })],
    ["the connection is lost", (r) => r.pcs[0].state("failed")],
  ]) {
    const r = await again();
    await meanwhile(r);
    await r.pass(1000);
    assert.deepEqual([r.mics.length, live(r)], [2, 0], name);
  }
  // An answer begins while the microphone is being opened once more: nothing cuts it off later.
  const e = ears();
  const late = rig({ micAfter: 300, more: { hears: e.hears } });
  void late.client.start("tap", {});
  await late.pass(300);
  e.on[0]();
  await connected(late);
  await late.server({ t: "text", who: "user", d: "Can I nap?" });
  await late.reply();
  void late.client.tap();
  await late.pass(3400);
  await late.server({ t: "text", who: "user", d: "Now?" });
  await late.server({ t: "text", who: "assistant", d: "Yes, twenty minutes are enough." });
  late.loud(true);
  await late.pass(9000);
  assert.deepEqual([late.out.ends, live(late)], [[], 0]);
  // The same at the start, and when the microphone is opened once more.
  const start = rig({ micAfter: 300, more: { retries: 1, micKnown: () => true } });
  void start.client.start("tap", {});
  await start.flush();
  start.pcs[0].state("failed"); // another connection, the same microphone
  await start.pass(400);
  assert.deepEqual([start.pcs.length, start.mics.length, live(start)], [2, 1, 1]);
  start.client.end();
  assert.equal(live(start), 0);
  const zeros = rig({ micAfter: 300, more: { hears: ears().hears } });
  void zeros.client.start("tap", {});
  await zeros.pass(3400); // it is being opened once more
  zeros.client.end();
  await zeros.pass(1000);
  assert.deepEqual([zeros.mics.length, live(zeros)], [2, 0]);
});

test("'hearing' only while the microphone is open and proven, whatever happened before it", async () => {
  // Every way back to the user's turn, with a microphone that works and with one that gives nothing.
  for (const works of [true, false]) {
    const seen = [];
    const e = ears();
    const r = rig({
      more: {
        retries: 1,
        hears: (mic, onSound) => {
          if (works) setImmediate(onSound);
          return e.hears(mic, onSound);
        },
        onMic: (m) => {
          seen.push(m);
          // Checked in every single moment it is said.
          if (m === "hearing")
            assert.ok(works && r.mics.some((x) => x.live && !x.muted), `${seen}`);
        },
      },
    });
    const now = () => seen.at(-1) ?? "off";
    const turn = works ? "hearing" : "waiting";
    const listens = async (name) => {
      await r.flush();
      if (!works) await r.pass(1600);
      assert.equal(now(), turn, `${name}, ${works}`);
    };
    // A start whose first connection fails.
    void r.client.start("handsfree", {});
    await r.flush();
    r.pcs[0].state("failed");
    await r.flush();
    assert.equal(r.pcs.length, 2);
    await connected(r, 1);
    await listens("after another connection");
    if (!works) {
      r.client.end();
      assert.equal(now(), "off");
      continue;
    }
    const answered = async () => {
      r.pcs.at(-1).says("response.created");
      await r.server({ t: "text", who: "assistant", d: "Two hours before bed is enough." });
      assert.equal(now(), "off", "not while an answer is spoken");
      await r.reply("Good night.");
      r.pcs.at(-1).says("response.done");
      await r.flush();
    };
    await r.server({ t: "text", who: "user", d: "Coffee?" });
    await answered();
    await listens("after an answer");
    assert.equal(r.client.say("And tea?"), true);
    assert.equal(now(), "off");
    await answered();
    await listens("after a typed question");
    // The phone mutes it for a moment, for example for Siri.
    r.mics.at(-1).muted = true;
    r.mics.at(-1).fire("mute");
    assert.equal(now(), "waiting");
    r.mics.at(-1).muted = false;
    r.mics.at(-1).fire("unmute");
    assert.equal(now(), "hearing");
    r.client.end("hidden"); // the app goes to the background
    assert.equal(now(), "off");
    // Back again, and tap to talk: talk again, and talk over an answer.
    void r.client.start("tap", {});
    await r.flush();
    await connected(r, 2);
    await listens("back from the background");
    await r.server({ t: "text", who: "user", d: "Can I nap?" });
    await answered();
    assert.equal(now(), "off", "it waits for a tap");
    await r.client.tap();
    await listens("talk again");
    await r.server({ t: "text", who: "user", d: "When?" });
    r.pcs[2].says("response.created");
    await r.server({ t: "text", who: "assistant", d: "Between one and three in the" });
    assert.equal(now(), "off");
    await r.client.tap();
    await listens("talking over an answer");
    r.client.end();
    assert.equal(now(), "off");
    closedAll(r);
  }
});

test("not 'hearing' while another connection is made and nothing can be kept; two quick taps try once", async () => {
  const seen = [];
  const e = ears();
  const more = { retries: 1, hold: () => null, hears: e.hears, onMic: (m) => seen.push(m) };
  const r = rig({ more });
  void r.client.start("handsfree", {});
  await r.flush();
  e.on[0]();
  await r.server({ t: "answer", sdp: "v=0" });
  await r.server({ t: "ready" });
  await r.flush();
  assert.equal(seen.at(-1), "hearing");
  r.pcs[0].state("failed");
  await r.flush();
  assert.deepEqual([r.pcs.length, seen.at(-1)], [2, "off"]);
  await connected(r, 1);
  assert.equal(seen.at(-1), "hearing");
  r.client.end();
  closedAll(r);

  const t = rig({
    micAfter: 100,
    more: { ...more, listens: () => false, wake: async () => false },
  });
  void t.client.start("handsfree", {});
  await t.pass(100);
  await connected(t);
  await t.pass(10_100);
  assert.deepEqual([t.client.status, seen.at(-1)], ["listening", "nothing"]);
  void t.client.tap();
  await t.client.tap();
  await t.pass(200);
  assert.deepEqual([t.out.ends.length, t.mics.length, t.mics[1].live], [0, 2, true]);
  t.client.end();
  closedAll(t);
});

test("the server is kept awake with what a start needs: on opening, coming back and touching, and not for ever", () => {
  const start = read("src/lib/live/start-call.server.ts");
  const modules = (t) => new Set([...t.matchAll(/import\("([^"]+)"\)/g)].map((m) => m[1]));
  const at = start.indexOf("export async function warmUp");
  const warm = modules(start.slice(at, start.indexOf("\n}\n", at)));
  const needed = modules(start.slice(start.indexOf("async function loadContext"), at));
  const from = start.indexOf("export async function startLiveCall");
  for (const m of modules(start.slice(from, start.indexOf("const call = runLiveCall", from))))
    needed.add(m);
  // The database client is loaded by the route itself; the owner's alert is for a start that has failed.
  for (const m of ["@/integrations/supabase/client.server", "@/lib/ops/alert.server"])
    needed.delete(m);
  assert.ok(needed.size >= 6);
  for (const m of needed) assert.ok(warm.has(m), `${m} is loaded only at the tap`);
  const route = read("src/routes/api/live.ts");
  const get = route.slice(route.indexOf("GET: async"), route.indexOf("POST: async"));
  assert.match(get, /await warmUp\(\);/);
  assert.doesNotMatch(get, /insert|update|enforceRateLimit|startLiveCall|connectEngine/);
  const hook = read("src/lib/live/useLiveVoice.ts");
  assert.match(hook, /const WARM_MS = 45_000;/);
  assert.match(hook, /setInterval\(\(\) => keepWarm\.current\(\), WARM_MS \+ 500\)/);
  assert.match(hook, /if \(warming\.current \|\| !wanted\(\)\) return;/);
  assert.match(
    hook,
    /const t = await token\.get\(\);[^;]*?if \(t && wanted\(\)\)\s*await fetch\("\/api\/live"/,
  );
  assert.match(
    hook,
    /now - warmAt\.current < WARM_MS \|\| now - usedAt\.current > USED_MS\) return;/,
  );
  assert.match(hook, /addEventListener\("pointerdown", used/);
  assert.match(hook, /addEventListener\("visibilitychange", again\)/);
  // The page prepares itself again every nine minutes; that is not somebody using it.
  assert.match(hook, /setInterval\(\(\) => getReady\.current\(false\), STAY_READY_MS\)/);
  assert.match(hook, /if \(used\) usedAt\.current = Date\.now\(\);/);
});

test("the microphone is on the screen in every moment, red only when it is on, with its own Cancel", () => {
  const src = read("src/components/companion/LiveCompanion.tsx");
  const button = src.slice(
    src.indexOf("{localPrefs.voiceInputEnabled && (\n            <Button"),
    src.indexOf("<Input\n            value={input}"),
  );
  assert.match(button, /onClick=\{\(\) => void handleMicTap\(\)\}\s*>/);
  assert.match(button, />\s*(\{\/\*[^*]*\*\/\}\s*)?<Mic className="[^"]*" \/>\s*<\/Button>/);
  assert.doesNotMatch(button, /Loader2|animate-spin/);
  assert.match(button, /micOn &&\s*"bg-rose-500/);
  assert.match(src, /const micOn = live\.mic === "hearing";/);
  assert.doesNotMatch(src, /Connecting…/);
  const words = src.slice(
    src.indexOf("function micLine"),
    src.indexOf("/**\n * The Companion with a live"),
  );
  assert.match(
    words,
    /if \(mic === "hearing"\) \{\s*if \(!connecting\) return "Listening…";[\s\S]*"Listening, go ahead";\s*\}/,
  );
  assert.equal(src.match(/"Listening…"/g).length, 1, "said in one place only");
  assert.match(
    src,
    /\{connecting && \(\s*<button[^>]*?onClick=\{\(\) => live\.end\(\)\}[\s\S]*?Cancel/,
  );
});
