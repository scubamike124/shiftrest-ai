// The iPhone app cannot ring a wake alarm while it is closed (no Web Push in
// the app shell; a local notification is silent under the ring switch or a
// Sleep Focus). It must therefore never offer, promise or confirm one.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { loadTs } from "./_load-ts.mjs";

const read = (p) => readFileSync(new URL("../" + p, import.meta.url), "utf8");
const availability = (native) =>
  loadTs("src/lib/alarm/availability.ts", {
    modules: { "@/lib/native-app": { isNativeApp: () => native } },
  });

test("the notice exists in the app only and names a working alternative", () => {
  assert.equal(availability(false).alarmNotice(), null, "website unchanged");
  assert.match(availability(true).alarmNotice(), /can't set a wake alarm[\s\S]*Clock app on your iPhone/);
});

function loadActions(native, calls) {
  const noop = new Proxy({}, { get: () => () => undefined });
  return loadTs("src/lib/companion/actions.ts", {
    modules: {
      "@/lib/alarm/availability": availability(native),
      "@/lib/sounds/mixer": { mixer: noop },
      "@/lib/sounds/catalog": { TRACK_BY_SLUG: {}, PRESETS: [{ slug: "deep_sleep", tracks: [] }] },
      "@/lib/events": {
        createEvent: async (e) => {
          calls.push(e);
          return { id: "ev1", startsAt: e.startsAt };
        },
        deleteEvent: async () => undefined,
      },
      "@/lib/alarm/foreground": { addAlarm: () => undefined },
      "@/lib/ai-memory": noop,
      "@/lib/prefs": noop,
      "@/lib/companion/voice-action-prefs": noop,
      "@/integrations/supabase/client": {
        supabase: {
          auth: {
            getSession: async () => ({ data: { session: { user: { id: "u1" } } } }),
            getUser: async () => ({ data: { user: { id: "u1" } } }),
          },
        },
      },
    },
    globals: { navigator: { onLine: true } },
  });
}

test("Companion: every alarm action is refused in the app and nothing is saved", async () => {
  const opened = [];
  const ctx = { navigate: (to) => opened.push(to), openBreathing() {} };
  for (const action of [
    { kind: "create_alarm", hour: 6, minute: 30 },
    { kind: "snooze_alarm", minutes: 10 },
    { kind: "recommend_smart_alarm", hour: 6, minute: 30 },
  ]) {
    const calls = [];
    const result = await loadActions(true, calls).executeAction(action, ctx);
    assert.equal(result.ok, false, action.kind);
    assert.match(result.message, /Clock app/, action.kind);
    assert.deepEqual(calls, [], action.kind);
  }
  assert.deepEqual(opened, []);
});

test("Companion on the website still saves an alarm", async () => {
  const calls = [];
  const result = await loadActions(false, calls).executeAction(
    { kind: "create_alarm", hour: 6, minute: 30 },
    { navigate() {}, openBreathing() {} },
  );
  assert.equal(result.ok, true, result.message);
  assert.equal(calls.length, 1);
});

test("the surfaces that offer an alarm check for the app", () => {
  assert.match(read("src/components/companion/CompanionQuickGrid.tsx"), /inNativeApp \? TILES\.filter\(\(t\) => t\.id !== "smart_alarm"\)/);
  assert.match(read("src/components/CompanionQuickAsk.tsx"), /inNativeApp && \/\\balarm\\b\/i/);
  assert.match(read("src/lib/voice/intent-executor.ts"), /case "wake_at": \{\s*const notice = alarmNotice\(\);\s*if \(notice\) return \{ ok: false, message: notice \};/);
  const companion = read("src/routes/companion.tsx");
  const guard = companion.indexOf('parseIntent(text).intent.kind === "wake_at"');
  assert.ok(guard > 0 && guard < companion.indexOf("setSending(true);", guard), "answered before the AI is asked");
  assert.match(read("src/routes/api/ai.ts"), /isNativeAppRequest\(request\.headers\)[\s\S]{0,120}cannot set wake alarms/);
});
