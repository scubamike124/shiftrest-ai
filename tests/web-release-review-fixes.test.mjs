// Review fixes for the consolidated web release (PR #124): meter refresh storm, per-account TTS
// cool-down, device-wide AI-derived storage, alarm and empty-reply speech must not spend allowance.
import assert from "node:assert/strict";
import test from "node:test";
import { makeLoader, read } from "./_ai-route-harness.mjs";

// ---- (1) the meter does not re-read the server once per TTS chunk ---------------------------

function virtualStore(extra = {}) {
  let t = 1_000_000;
  const timers = [];
  let reads = 0;
  const { createAllowanceStore } = makeLoader()("src/lib/ai/allowance-store.ts");
  const s = createAllowanceStore({
    fetchSnapshot: async () => {
      reads++;
      return { state: "ok", remaining: 1, unlimited: false };
    },
    schedule: (fn, ms) => timers.push({ at: t + ms, fn }),
    now: () => t,
    ...extra,
  });
  const advance = async (ms) => {
    const end = t + ms;
    for (;;) {
      timers.sort((a, b) => a.at - b.at);
      const next = timers[0];
      if (!next || next.at > end) break;
      timers.shift();
      t = Math.max(t, next.at);
      next.fn();
      await new Promise((r) => setImmediate(r));
    }
    t = end;
  };
  return { s, advance, reads: () => reads, now: () => t };
}

test("meter: 10 usage notifications within 2 s cause at most 2 server reads", async () => {
  const v = virtualStore();
  v.s.setUser("A");
  await v.advance(100);
  const before = v.reads();
  for (let i = 0; i < 10; i++) {
    v.s.markUsed();
    await v.advance(200);
  }
  await v.advance(60_000);
  assert.ok(v.reads() - before <= 2, `reads after the burst: ${v.reads() - before}`);
  assert.ok(v.reads() - before >= 1, "the meter still catches up with the server");
});

test("meter: a long conversation of steady usage keeps reading, but never more than 6 reads a minute", async () => {
  const v = virtualStore();
  v.s.setUser("A");
  await v.advance(100);
  const before = v.reads();
  for (let i = 0; i < 60; i++) {
    v.s.markUsed();
    await v.advance(1000);
  }
  const reads = v.reads() - before;
  assert.ok(reads >= 2, `still reads while usage continues (${reads})`);
  assert.ok(reads <= 7, `at most about 6 per minute (${reads})`);
  await v.advance(60_000);
  assert.equal(v.s.getView().status, "ready", "settles to a server number once usage stops");
});

test("meter: a different account's pending read never lands after a user change", async () => {
  const v = virtualStore();
  v.s.setUser("A");
  v.s.markUsed();
  v.s.setUser("B");
  const before = v.reads();
  await v.advance(60_000);
  assert.ok(v.reads() - before <= 1, "only B's own read");
});

// ---- (2) the TTS allowance cool-down belongs to one account ----------------------------------

function sharedWorld() {
  const map = new Map();
  const mk = () => {
    const m = new Map();
    return {
      m,
      getItem: (k) => (m.has(k) ? m.get(k) : null),
      setItem: (k, v) => void m.set(k, String(v)),
      removeItem: (k) => void m.delete(k),
      key: (i) => [...m.keys()][i] ?? null,
      get length() { return m.size; },
    };
  };
  const ls = mk();
  const ss = mk();
  const window = { localStorage: ls, sessionStorage: ss, dispatchEvent() {}, addEventListener() {}, removeEventListener() {} };
  const load = makeLoader({}, { window, localStorage: ls, sessionStorage: ss, CustomEvent: class {} });
  return { map, ls, ss, load };
}
function fakeAuth() {
  const subs = new Set();
  return {
    onAuthStateChange(cb) {
      subs.add(cb);
      return { data: { subscription: { unsubscribe: () => subs.delete(cb) } } };
    },
    emit(event, uid) {
      for (const cb of [...subs]) cb(event, uid ? { user: { id: uid } } : null);
    },
  };
}

test("account A refused -> sign out -> account B signs in: B sees no cool-down notice and the mic may open", () => {
  const { load } = sharedWorld();
  const tts = load("src/lib/companion/tts-fetch.ts");
  const guard = load("src/lib/offline/cache-guard.ts");
  const auth = fakeAuth();
  guard.installOfflineCacheGuard(auth, "A");
  tts.noteAllowanceRejected(Date.now(), "2026-12-22T21:30:00.000Z");
  assert.equal(tts.isAllowanceCoolingDown(), true);
  auth.emit("SIGNED_OUT", null);
  assert.equal(tts.isAllowanceCoolingDown(), false, "signed out: nothing carries over");
  assert.equal(tts.allowanceNextFree(), null);
  auth.emit("SIGNED_IN", "B");
  assert.equal(tts.isAllowanceCoolingDown(), false);
  assert.equal(tts.isTtsProviderCoolingDown("openai"), false, "B's first spoken reply may ask the provider");
});

test("a switch A -> B with no sign-out event also drops A's cool-down; the same account's token refresh does not", () => {
  const { load } = sharedWorld();
  const tts = load("src/lib/companion/tts-fetch.ts");
  const guard = load("src/lib/offline/cache-guard.ts");
  const auth = fakeAuth();
  guard.installOfflineCacheGuard(auth, "A");
  tts.noteAllowanceRejected(Date.now());
  auth.emit("TOKEN_REFRESHED", "A");
  assert.equal(tts.isAllowanceCoolingDown(), true, "same account: the refusal still holds");
  auth.emit("SIGNED_IN", "B");
  assert.equal(tts.isAllowanceCoolingDown(), false);
});

// ---- (4a) device-wide AI-derived storage is per account --------------------------------------

test("action history: a second account on the same device never sees the first account's actions", () => {
  const { load, ls, ss } = sharedWorld();
  const hist = load("src/lib/companion/action-history.ts");
  const guard = load("src/lib/offline/cache-guard.ts");
  const auth = fakeAuth();
  guard.installOfflineCacheGuard(auth, "A");
  const snap = { kind: "set_alarm" };
  hist.recordHistory({ kind: "set_alarm", label: "Alarm for A", status: "completed", message: "done", snapshot: snap });
  assert.equal(hist.listHistory().length, 1);
  // a pre-fix device-wide copy is also left on the device
  ls.setItem("restpilot.companion.history.v1", JSON.stringify([{ id: "x", label: "legacy" }]));
  ss.setItem("rp_right_now_v1", JSON.stringify({ action: "A's right-now" }));
  ss.setItem("rp_whisper_dismissed_v1", JSON.stringify(["a-obs"]));
  auth.emit("SIGNED_OUT", null);
  assert.equal(hist.listHistory().length, 0, "signed out: no history is shown");
  auth.emit("SIGNED_IN", "B");
  assert.equal(hist.listHistory().length, 0, "B starts empty");
  hist.recordHistory({ kind: "set_alarm", label: "Alarm for B", status: "completed", message: "ok", snapshot: snap });
  assert.equal(JSON.stringify(hist.listHistory().map((e) => e.label)), JSON.stringify(["Alarm for B"]));
  const keys = [...ls.m.keys()].filter((k) => k.includes("history"));
  assert.equal(JSON.stringify(keys), JSON.stringify(["restpilot.companion.history.v1:B"]), "A's copy and the legacy device-wide copy are removed");
  assert.equal(ss.getItem("rp_right_now_v1"), null);
  assert.equal(ss.getItem("rp_whisper_dismissed_v1"), null);
  auth.emit("SIGNED_IN", "A");
  assert.equal(hist.listHistory().length, 0, "A's history was purged when B signed in, not resurrected");
});

test("action history without a signed-in user stores nothing", () => {
  const { load, ls } = sharedWorld();
  const hist = load("src/lib/companion/action-history.ts");
  hist.recordHistory({ kind: "set_alarm", label: "x", status: "completed", message: "m", snapshot: { kind: "set_alarm" } });
  assert.equal(hist.listHistory().length, 0);
  assert.equal([...ls.m.keys()].length, 0);
});

// ---- (4b, 4c) speech that nobody tapped for must not spend allowance --------------------------

test("the alarm announcement uses the phone's voice only", () => {
  const fg = read("src/lib/alarm/foreground.ts");
  assert.match(fg, /speakQueued\(msg, \{ mode: "normal", deviceOnly: true \}\)/);
});

test("an empty reply: one visible notice (the chat line), spoken by the phone's voice only, no extra toast", () => {
  const page = read("src/routes/companion.tsx");
  const i = page.indexOf("if (isEmptyReply(assistant))");
  assert.ok(i > 0);
  const block = page.slice(i, page.indexOf("} catch (e)", i));
  assert.match(block, /speakIfEnabled\(EMPTY_REPLY_MESSAGE, \{ deviceOnly: true \}\)/);
  assert.doesNotMatch(block, /toast\./);
  assert.match(page, /async function speakIfEnabled\(text: string, opts: \{ deviceOnly\?: boolean \} = \{\}\)/);
  assert.match(page, /source: "assistant_reply",\s*\.\.\.\(opts\.deviceOnly \? \{ deviceOnly: true \} : \{\}\)/);
});

test("guard: unattended speech (timers, alarms) is always device-voice only", async () => {
  const { readdirSync, statSync } = await import("node:fs");
  const bad = [];
  const walk = (d) => {
    for (const n of readdirSync(new URL(d + "/", new URL("../", import.meta.url)))) {
      const f = `${d}/${n}`;
      if (statSync(new URL(f, new URL("../", import.meta.url))).isDirectory()) walk(f);
      else if (/\.(ts|tsx)$/.test(n)) {
        const src = read(f);
        for (const m of src.matchAll(/speakQueued\([^;]*\);/g)) if (!/deviceOnly: true/.test(m[0])) bad.push(f);
      }
    }
  };
  walk("src/lib/alarm");
  assert.equal(JSON.stringify(bad), "[]", "an alarm announcement fires with no tap: it must use the phone's voice");
});
