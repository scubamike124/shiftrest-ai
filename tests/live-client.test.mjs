// The page's side of a live call: the microphone is open only while the user may speak, it is closed
// however the call ends, and a call cannot be left open. The real LiveClient; WebRTC, microphone,
// audio element and clock are stand-ins, so this proves the logic, not an iPhone.
import assert from "node:assert/strict";
import test from "node:test";
import { makeLoader, read } from "./_ai-route-harness.mjs";

function rig({ mic = "ok", answer = null, quiet = false, micAfter = 0 } = {}) {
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
  const log = [];
  const out = { status: [], ends: [], turns: [], text: [], crisis: 0, aborted: false };
  const track = () => {
    const h = {};
    const t = {
      muted: false,
      live: true,
      stop: () => (t.live = false),
      addEventListener: (n, f) => (h[n] = f),
      fire: (n) => h[n]?.(),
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
        addTrack: (t) => ((pc.sending = t), { replaceTrack: async (x) => void (pc.sending = x) }),
        createDataChannel: () => ({
          readyState: "open",
          send: (d) => pc.commands.push(JSON.parse(d).type),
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
    onCrisis: () => out.crisis++,
    onEnd: (end, line) => out.ends.push([end, line]),
  });
  return {
    client,
    out,
    audio,
    mics,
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
  await r.server({ t: "closing", reason: "access" });
  await r.pass(3000);
  assert.equal(r.out.ends.length, 0);
  assert.equal(r.audio.paused, false);
  assert.equal(r.mics[0].live, false, "but the user is not listened to any more");
  r.loud(false);
  await r.pass(3000);
  assert.equal(r.out.ends[0][0], "access");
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

test("refusals of the server are told in one plain sentence without a sale", async () => {
  for (const [status, body, end, say] of [
    [
      429,
      { code: "voice_minutes", error: "You've used your voice minutes for now." },
      "minutes",
      /voice minutes/,
    ],
    [
      403,
      { code: "premium_required", error: "Your free 24 hours are over." },
      "refused",
      /24 hours are over/,
    ],
    [403, { code: "ai_consent_required" }, "refused", /permission to use AI/],
    [429, { code: "rate_limited" }, "refused", /wait a moment/],
    [503, { code: "live_voice_off", error: "raw text" }, "refused", /keep typing/],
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

test("the page around it: ends on leaving, gives the audio session and the sleep sounds back, asks AI permission first", () => {
  const hook = read("src/lib/live/useLiveVoice.ts");
  assert.match(
    hook,
    /"visibilitychange"[\s\S]*"pagehide"[\s\S]*leave\(\);\s*leavePlaybackSession\(\);/,
  );
  assert.match(hook, /microphoneWanted\(\);\s*mixer\.pauseForCall\(\);/);
  assert.match(
    hook,
    /onEnd:[\s\S]{0,200}silence\?\.release\(\);\s*microphoneReleased\(\);\s*void mixer\.resumeAfterCall\(\);/,
  );
  const page = read("src/components/companion/LiveCompanion.tsx");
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
  assert.match(page, /<audio ref=\{live\.audioRef\} playsInline/);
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
    /In a live voice conversation also your latest messages/,
  );
  assert.equal((await access(true).mayUseLiveVoice({})).allowed, true);
  assert.match(
    read("src/routes/api/live.ts"),
    /await mayUseLiveVoice\(request\);\s*if \(!allowed\)/,
  );
  assert.match(
    read("src/lib/live/live-access.functions.ts"),
    /requireSupabaseAuth[\s\S]*mayUseLiveVoice\(request\)\)\.allowed/,
  );
  // No answer, an error or false: the page of before.
  assert.match(read("src/routes/companion.tsx"), /if \(live !== true\) return <CompanionPage \/>;/);
  // The recorder of that page does not know the new audio session.
  for (const f of [
    "src/lib/companion/speak.ts",
    "src/lib/voice/useMicRecorder.ts",
    "src/lib/voice/useCompanionMic.ts",
  ])
    assert.doesNotMatch(read(f), /audio-session/, f);
});
