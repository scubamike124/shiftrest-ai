import { expect, test } from "bun:test";
import { LocalMic, type Recognizer } from "../src/lib/voice/native-recognition";

function setup(denied = false) {
  let time = 1,
    permission = true,
    available = true,
    partial = "draft",
    rms = 0.05;
  const events: string[] = [],
    replies: string[] = [];
  const call = async (method: string) => {
    events.push(method);
    if (method === "prepare") return { available, denied };
    if (method === "poll")
      return { partial, frames: Array.from({ length: 10 }, () => ({ ms: 10, rms })) };
    if (method === "finish") return { text: "Final message" };
  };
  const mic = new LocalMic(
    call as Recognizer,
    () => permission,
    () => {},
    () => time,
  );
  const start = () =>
    mic.start((blob, meta) => {
      expect(blob).toBeNull();
      replies.push(meta.localText ?? "");
    }, "en-US");
  return {
    mic,
    events,
    replies,
    start,
    deny: () => {
      permission = false;
    },
    unavailable: () => {
      available = false;
    },
    frame: async (n: number, voice: boolean, words: string, step = 100) => {
      rms = voice ? 0.05 : 0.001;
      partial = words;
      for (let i = 0; i < n; i++) {
        time += step;
        await Bun.sleep(85);
      }
    },
  };
}

test("local tap submits one final transcript and no WAV", async () => {
  const s = setup();
  await s.start();
  await s.mic.stop();
  await s.mic.stop();
  expect(s.events).toEqual(["prepare", "begin", "finish"]);
  expect(s.replies).toEqual(["Final message"]);
});
test("unavailable recognizer before recording keeps the original web path available", async () => {
  const s = setup();
  s.unavailable();
  expect(await s.start()).toBe("fallback");
  expect(s.events).not.toContain("begin");
  expect(s.replies).toHaveLength(0);
});
test("consent revocation cancels capture with no partial submission", async () => {
  const s = setup();
  await s.start();
  s.deny();
  await s.mic.stop();
  expect(s.events.at(-1)).toBe("discard");
  expect(s.replies).toHaveLength(0);
});
test("native listening preserves a mid-sentence pause, finalizes once, can reopen", async () => {
  const s = setup();
  await s.start();
  await s.frame(5, true, "I");
  await s.frame(12, false, "I");
  expect(s.mic.state).toBe("listening");
  await s.frame(6, true, "I work nights");
  await s.frame(24, false, "I work nights");
  expect(s.replies).toEqual(["Final message"]);
  await s.start();
  expect(s.mic.state).toBe("listening");
  s.mic.cancel();
}, 8000);
test("late final after cancellation cannot reach a new conversation", async () => {
  let finish!: (s: unknown) => void;
  const call = async (method: string) =>
    method === "prepare"
      ? { available: true }
      : method === "finish"
        ? new Promise((r) => (finish = r))
        : undefined;
  const mic = new LocalMic(
    call as Recognizer,
    () => true,
    () => {},
  );
  const replies: string[] = [];
  await mic.start(() => replies.push("old"), "en-US");
  const pending = mic.stop();
  expect(mic.capturePending).toBe(true);
  mic.cancel();
  expect(mic.capturePending).toBe(false);
  await mic.start(() => replies.push("new"), "en-US");
  finish({ text: "old" });
  await pending;
  expect(replies).toEqual([]);
  expect(mic.state).toBe("listening");
  mic.cancel();
});

test("a system prompt that requires another tap cannot silently switch to cloud capture", async () => {
  const calls: string[] = [];
  const call = async (method: string) => {
    calls.push(method);
    return { available: false, retry: true };
  };
  const mic = new LocalMic(
    call as Recognizer,
    () => true,
    () => {},
  );
  expect(
    await mic.start(() => {
      throw Error("unexpected transcript");
    }, "en-US"),
  ).toBeUndefined();
  expect(mic.state).toBe("error");
  expect(calls).toEqual(["prepare", "discard"]);
});

test("denying native permission never starts capture or selects web upload", async () => {
  const s = setup(true);
  s.unavailable();
  expect(await s.start()).toBeUndefined();
  expect(s.mic.state).toBe("denied");
  expect(s.events).toEqual(["prepare", "discard"]);
});

test("quiet partials get a full pause after revisions without the no-speech wait", async () => {
  const s = setup();
  await s.start();
  await s.frame(4, false, "quiet", 500);
  await s.frame(4, false, "quiet voice", 500);
  expect(s.mic.state).toBe("listening");
  await s.frame(2, false, "quiet voice", 500);
  expect(s.replies).toEqual(["Final message"]);
});

test("a continuous utterance crosses 16 seconds without discard", async () => {
  const s = setup();
  await s.start();
  for (let i = 0; i < 18; i++) await s.frame(1, true, "word " + i, 1000);
  expect(s.mic.state).toBe("listening");
  await s.mic.stop();
  expect(s.replies).toEqual(["Final message"]);
  expect(s.events).not.toContain("discard");
});
