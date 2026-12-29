// Apple Health (HealthKit) data mapping and its privacy rule. Pure logic.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
process.env.TZ = "America/New_York";

async function load(entry) {
  // Inside the repo, so bundled-out packages resolve from node_modules.
  const cache = path.join(root, "node_modules", ".cache");
  fs.mkdirSync(cache, { recursive: true });
  const out = path.join(fs.mkdtempSync(path.join(cache, "rp-ah-")), "m.mjs");
  await build({
    entryPoints: [path.join(root, entry)],
    bundle: true,
    format: "esm",
    platform: "node",
    outfile: out,
    alias: { "@": path.join(root, "src") },
    // The supabase client is imported (type-only in practice) through prefs/shifts.
    external: ["@supabase/*"],
    jsx: "automatic",
    logLevel: "silent",
  });
  return import(pathToFileURL(out).href);
}

const AH = await load("src/lib/health/apple-health.ts");
// main (Lovable) port: the four tests of device-insights (Apple Health folded into the
// on-phone plan) are not here yet. They return with that port; see docs/HANDOVER-CODEX-2026-12.md.

// Local-time ISO helper (TZ above): t('2026-11-14 23:00') -> ISO string.
const t = (s) => new Date(s.replace(" ", "T")).toISOString();
const S = (start, end, value) => ({ start: t(start), end: t(end), value });

// A Watch night with stages + the iPhone's overlapping "asleep" + an "inBed" span.
const night = [
  S("2026-11-14 22:30", "2026-11-15 06:30", "inBed"),
  S("2026-11-14 23:00", "2026-11-15 01:00", "core"),
  S("2026-11-15 01:00", "2026-11-15 02:00", "deep"),
  S("2026-11-15 02:00", "2026-11-15 02:30", "awake"),
  S("2026-11-15 02:30", "2026-11-15 04:30", "core"),
  S("2026-11-15 04:30", "2026-11-15 06:00", "rem"),
  S("2026-11-14 23:00", "2026-11-15 02:00", "asleep"), // iPhone, overlaps the Watch
];

test("one night: union of sources, awake excluded, stages, efficiency, wake date", () => {
  const [n, ...rest] = AH.mapAppleHealthNights({ sleep: night });
  assert.equal(rest.length, 0);
  assert.equal(n.provider, "apple-health");
  assert.equal(n.date, "2026-11-15");
  assert.equal(
    n.sleepDurationMin,
    6.5 * 60,
    "23:00–06:00 minus 30 min awake, overlaps counted once",
  );
  assert.equal(n.awakeMin, 30);
  assert.equal(n.deepMin, 60);
  assert.equal(n.remMin, 90);
  assert.equal(n.lightMin, 240);
  assert.equal(
    n.sleepEfficiency,
    Math.round((390 / 480) * 100) / 100,
    "asleep ÷ 22:30–06:30 in bed",
  );
  assert.equal(n.sleepStart, t("2026-11-14 22:30"));
  assert.equal(n.sleepEnd, t("2026-11-15 06:30"));
});

test("in-bed only (an iPhone bedtime schedule) is not measured sleep", () => {
  assert.deepEqual(
    AH.mapAppleHealthNights({ sleep: [S("2026-11-14 22:00", "2026-11-15 06:00", "inBed")] }),
    [],
  );
});

test("day sleep after a night shift is dated to the day it ends; a nap adds to that day", () => {
  const nights = AH.mapAppleHealthNights({
    sleep: [
      S("2026-11-15 08:30", "2026-11-15 14:30", "asleep"),
      S("2026-11-15 19:00", "2026-11-15 19:40", "asleep"),
    ],
  });
  assert.equal(nights.length, 1);
  assert.equal(nights[0].date, "2026-11-15");
  assert.equal(nights[0].sleepDurationMin, 6 * 60 + 40);
  assert.equal(nights[0].sleepStart, t("2026-11-15 08:30"), "main session is the longest one");
  assert.equal(nights[0].deepMin, null, 'no stage data from an unspecified "asleep" source');
});

test("HRV averages SDNN inside the main sleep; resting HR is that day's latest", () => {
  const [n] = AH.mapAppleHealthNights({
    sleep: night,
    hrv: [
      { start: t("2026-11-15 01:30"), end: t("2026-11-15 01:31"), ms: 40 },
      { start: t("2026-11-15 05:00"), end: t("2026-11-15 05:00"), ms: 50 }, // instantaneous reading
      { start: t("2026-11-15 15:00"), end: t("2026-11-15 15:01"), ms: 90 }, // daytime: ignored
      { start: t("2026-11-15 03:00"), end: t("2026-11-15 03:01"), ms: -5 }, // invalid: ignored
    ],
    restingHeartRate: [
      { start: t("2026-11-14 08:00"), end: t("2026-11-14 08:00"), bpm: 70 },
      { start: t("2026-11-15 07:00"), end: t("2026-11-15 07:00"), bpm: 55 },
      { start: t("2026-11-15 20:00"), end: t("2026-11-15 20:00"), bpm: 57.4 },
    ],
  });
  assert.equal(n.hrvMs, 45);
  assert.equal(n.restingHr, 57);
});

test("garbage and unknown values are ignored, never thrown on", () => {
  assert.deepEqual(AH.mapAppleHealthNights(null), []);
  assert.deepEqual(
    AH.mapAppleHealthNights({
      sleep: [
        { start: "x", end: "y", value: "asleep" },
        { start: t("2026-11-15 01:00"), end: t("2026-11-15 00:00"), value: "asleep" },
        S("2026-11-15 01:00", "2026-11-15 05:00", "mystery"),
      ],
    }),
    [],
  );
});

test("last night means ended today or yesterday; older nights are history only", () => {
  const nights = AH.mapAppleHealthNights({ sleep: night });
  assert.equal(AH.lastNightFrom(nights, new Date(2026, 10, 15, 12)).date, "2026-11-15");
  assert.equal(AH.lastNightFrom(nights, new Date(2026, 10, 16, 12)).date, "2026-11-15");
  assert.equal(AH.lastNightFrom(nights, new Date(2026, 10, 18, 12)), null);
  assert.equal(
    AH.recentNights(nights, new Date(2026, 11, 15)).length,
    0,
    "a month later it is dropped",
  );
});

// ---- device insights: privacy rule and labels ----
const prefs = {
  windDownMin: 60,
  sleepHours: 8,
  cycleWeeks: 1,
  cycleAnchor: null,
  currentTz: null,
  homeTz: null,
};
const shifts = [0, 1, 2, 3, 4].map((day) => ({
  id: `s${day}`,
  day,
  weekIndex: 0,
  start: 7 * 60,
  end: 19 * 60,
}));
const now = new Date(2026, 10, 15, 12);
// Seven short nights with falling HRV: sleep debt and an HRV drop.
const shortNights = Array.from({ length: 7 }, (_, i) => ({
  provider: "apple-health",
  date: `2026-11-${String(9 + i).padStart(2, "0")}`,
  sleepStart: t(`2026-11-${String(8 + i).padStart(2, "0")} 23:30`),
  sleepEnd: t(`2026-11-${String(9 + i).padStart(2, "0")} 04:30`),
  sleepDurationMin: 300,
  sleepEfficiency: 0.78,
  deepMin: 40,
  remMin: 50,
  lightMin: 210,
  awakeMin: 20,
  hrvMs: i < 4 ? 60 : 40,
  restingHr: 61,
}));

test("web fallback: the Apple Health connector stays hidden outside the iPhone app", async () => {
  const store = await load("src/lib/health/apple-health-store.ts");
  assert.equal(await store.appleHealthAvailable(), false, "no window/Capacitor: hidden");
  globalThis.window = {
    Capacitor: { isNativePlatform: () => false, Plugins: { RestPilotHealth: {} } },
  };
  try {
    assert.equal(
      await store.appleHealthAvailable(),
      false,
      "browser with a Capacitor web runtime: hidden",
    );
    globalThis.window = {
      Capacitor: {
        isNativePlatform: () => true,
        getPlatform: () => "android",
        isPluginAvailable: () => true,
        Plugins: { RestPilotHealth: { isAvailable: async () => ({ available: true }) } },
      },
    };
    assert.equal(await store.appleHealthAvailable(), false, "Android shell: hidden");
    globalThis.window = {
      Capacitor: {
        isNativePlatform: () => true,
        getPlatform: () => "ios",
        isPluginAvailable: () => false,
        Plugins: {},
      },
    };
    assert.equal(
      await store.appleHealthAvailable(),
      false,
      "older iPhone build without the plugin: hidden",
    );
    globalThis.window = {
      Capacitor: {
        isNativePlatform: () => true,
        getPlatform: () => "ios",
        isPluginAvailable: () => true,
        Plugins: { RestPilotHealth: { isAvailable: async () => ({ available: true }) } },
      },
    };
    assert.equal(await store.appleHealthAvailable(), true, "iPhone app with the plugin: shown");
  } finally {
    delete globalThis.window;
  }
});

test("legacy Health measurements are purged and Disconnect removes the connection", async () => {
  const store = await load("src/lib/health/apple-health-store.ts");
  const mem = new Map();
  globalThis.window = {
    localStorage: {
      getItem: (k) => mem.get(k) ?? null,
      setItem: (k, v) => mem.set(k, String(v)),
      removeItem: (k) => mem.delete(k),
    },
    dispatchEvent: () => true,
  };
  globalThis.CustomEvent ??= class {
    constructor(n) {
      this.type = n;
    }
  };
  try {
    mem.set(
      "rp:apple-health:v1",
      JSON.stringify({
        v: 1,
        ownerUserId: "alice",
        connectedAt: "x",
        lastReadAt: "x",
        nights: shortNights,
      }),
    );
    store.setAppleHealthAccount("alice");
    assert.equal(store.loadAppleHealth("alice").nights.length, 0);
    assert.deepEqual(JSON.parse(mem.get("rp:apple-health:v1")).nights, []);
    store.setAppleHealthAccount("bob");
    assert.equal(store.loadAppleHealth("bob"), null, "another account never sees it");
    assert.equal(mem.size, 0, "and it is purged");
    mem.set(
      "rp:apple-health:v1",
      JSON.stringify({
        v: 1,
        ownerUserId: "alice",
        connectedAt: "x",
        lastReadAt: "x",
        nights: shortNights,
      }),
    );
    store.clearAppleHealth();
    assert.equal(mem.size, 0);
    assert.equal(store.loadAppleHealth("alice"), null);
  } finally {
    delete globalThis.window;
  }
});

test('awake time is removed even when another source says "asleep" over it', () => {
  const [n] = AH.mapAppleHealthNights({
    sleep: [
      S("2026-11-14 23:00", "2026-11-15 07:00", "asleep"), // a ring/app writes one long block
      S("2026-11-14 23:00", "2026-11-15 02:00", "core"), // the Watch
      S("2026-11-15 02:00", "2026-11-15 03:00", "awake"),
      S("2026-11-15 03:00", "2026-11-15 07:00", "core"),
    ],
  });
  assert.equal(n.sleepDurationMin, 420, "8 h minus the 1 h the Watch saw awake");
  assert.equal(n.awakeMin, 60);
  assert.ok(n.deepMin + n.remMin + n.lightMin <= n.sleepDurationMin, "stages never exceed sleep");
});

test("stages from different sources never overlap or exceed total sleep", () => {
  const [n] = AH.mapAppleHealthNights({
    sleep: [
      S("2026-11-14 23:00", "2026-11-15 06:00", "core"),
      S("2026-11-15 01:00", "2026-11-15 02:00", "deep"),
      S("2026-11-15 01:00", "2026-11-15 02:00", "core"), // second source disagrees
      S("2026-11-15 04:00", "2026-11-15 05:00", "rem"),
    ],
  });
  assert.equal(n.sleepDurationMin, 420);
  assert.deepEqual([n.deepMin, n.remMin, n.lightMin], [60, 60, 300]);
});

test("a long in-bed record does not merge an evening nap into the night", () => {
  const nights = AH.mapAppleHealthNights({
    sleep: [
      S("2026-11-14 18:00", "2026-11-15 07:00", "inBed"),
      S("2026-11-14 18:30", "2026-11-14 19:00", "asleep"),
      S("2026-11-14 23:00", "2026-11-15 07:00", "asleep"),
    ],
  });
  const night = nights.find((x) => x.date === "2026-11-15");
  assert.equal(night.sleepDurationMin, 480);
  assert.equal(
    night.sleepStart,
    t("2026-11-14 22:00"),
    "in-bed time counts only within an hour of the sleep",
  );
  assert.equal(night.sleepEfficiency, Math.round((480 / 540) * 100) / 100);
  const nap = nights.find((x) => x.date === "2026-11-14");
  assert.equal(nap.sleepDurationMin, 30, "the nap stays its own entry, not glued to the night");
});

test("a failed HealthKit read keeps the last good nights and does not count as a read", async () => {
  const store = await load("src/lib/health/apple-health-store.ts");
  const mem = new Map();
  let reply = { sleep: [], hrv: [], restingHeartRate: [], partialError: "com.apple.healthkit:6" };
  globalThis.window = {
    Capacitor: {
      isNativePlatform: () => true,
      getPlatform: () => "ios",
      isPluginAvailable: () => true,
      Plugins: {
        RestPilotHealth: {
          requestReadAuthorization: async () => ({ requested: true }),
          readSamples: async () => reply,
        },
      },
    },
    localStorage: {
      getItem: (k) => mem.get(k) ?? null,
      setItem: (k, v) => mem.set(k, String(v)),
      removeItem: (k) => mem.delete(k),
    },
    dispatchEvent: () => true,
  };
  globalThis.CustomEvent ??= class {
    constructor(n) {
      this.type = n;
    }
  };
  try {
    store.setAppleHealthAccount("alice");
    reply = { sleep: night };
    const initial = await store.connectAppleHealth("alice");
    assert.equal(initial.nights.length, 1);
    const persisted = JSON.parse(mem.get("rp:apple-health:v1"));
    assert.deepEqual(persisted.nights, []);
    assert.equal(persisted.lastReadAt, null);
    reply = { sleep: [], hrv: [], restingHeartRate: [], partialError: "com.apple.healthkit:6" };
    const kept = await store.refreshAppleHealth("alice");
    assert.equal(kept.nights.length, 1);
    assert.equal(kept.lastReadAt, initial.lastReadAt, "not marked as read, so it retries");
    store.resumeAppleHealth();
    assert.deepEqual(store.loadAppleHealth("alice").nights, []);
    assert.deepEqual((await store.refreshAppleHealth("alice")).nights, []);
    reply = { sleep: night };
    const fresh = await store.refreshAppleHealth("alice");
    assert.equal(fresh.nights.length, 1);
    assert.ok(fresh.lastReadAt);
    reply = { sleep: [], partialError: "com.apple.healthkit:4" };
    assert.deepEqual((await store.refreshAppleHealth("alice")).nights, []);
    reply = { sleep: night };
    assert.equal((await store.refreshAppleHealth("alice")).nights.length, 1);
    reply = { sleep: [] };
    assert.deepEqual((await store.refreshAppleHealth("alice")).nights, []);
    assert.deepEqual(store.loadAppleHealth("alice").nights, []);
  } finally {
    delete globalThis.window;
  }
});

test("a partial Health read never restores absent metrics and a failed storage wipe stays disconnected", async () => {
  const store = await load("src/lib/health/apple-health-store.ts");
  const mem = new Map();
  let reply = {
    sleep: night,
    hrv: [{ ...night[1], ms: 44 }],
    restingHeartRate: [{ ...night[1], bpm: 58 }],
  };
  globalThis.window = {
    Capacitor: {
      isNativePlatform: () => true,
      getPlatform: () => "ios",
      isPluginAvailable: () => true,
      Plugins: {
        RestPilotHealth: {
          requestReadAuthorization: async () => ({ requested: true }),
          readSamples: async () => reply,
        },
      },
    },
    localStorage: {
      getItem: (k) => mem.get(k) ?? null,
      setItem: (k, v) => mem.set(k, String(v)),
      removeItem: () => {
        throw new Error("unavailable");
      },
    },
    dispatchEvent: () => true,
  };
  try {
    store.setAppleHealthAccount("alice");
    const initial = await store.connectAppleHealth("alice");
    assert.equal(initial.nights[0].hrvMs, 44);
    reply = { sleep: night, partialError: "com.apple.healthkit:6" };
    const next = await store.refreshAppleHealth("alice");
    assert.deepEqual(
      [next.nights[0].hrvMs, next.nights[0].restingHr, next.lastReadAt],
      [null, null, null],
    );
    window.localStorage.setItem = () => {
      throw new Error("blocked");
    };
    store.clearAppleHealth();
    assert.equal(store.loadAppleHealth("alice"), null);
    assert.equal(await store.refreshAppleHealth("alice"), null);
  } finally {
    delete globalThis.window;
  }
});

test("background re-read: due after an hour, at most once per 15 minutes", async () => {
  const store = await load("src/lib/health/apple-health-store.ts");
  const now = Date.parse("2026-11-15T12:00:00Z");
  const min = 60_000;
  const stale = { lastReadAt: new Date(now - 61 * min).toISOString() };
  const fresh = { lastReadAt: new Date(now - 10 * min).toISOString() };
  assert.equal(store.autoRefreshDue(fresh, 0, now), false, "fresh data is not re-read");
  assert.equal(store.autoRefreshDue(stale, 0, now), true, "stale data is re-read");
  assert.equal(store.autoRefreshDue({ lastReadAt: null }, 0, now), true, "never read is due");
  // A partly failed read saves without updating lastReadAt; the next render
  // must not start another read straight away.
  assert.equal(store.autoRefreshDue(stale, now - 1 * min, now), false, "no tight retry loop");
  assert.equal(store.autoRefreshDue(stale, now - 16 * min, now), true, "retries after 15 minutes");
});

test("a refresh that finishes after another account connected leaves that copy alone", async () => {
  const store = await load("src/lib/health/apple-health-store.ts");
  const mem = new Map();
  const bob = JSON.stringify({
    v: 1,
    ownerUserId: "bob",
    connectedAt: "x",
    lastReadAt: null,
    nights: [],
  });
  globalThis.window = {
    Capacitor: {
      isNativePlatform: () => true,
      getPlatform: () => "ios",
      isPluginAvailable: () => true,
      Plugins: {
        RestPilotHealth: {
          // Bob connects on this phone while Alice's read is still running.
          readSamples: async () => (mem.set("rp:apple-health:v1", bob), { sleep: night }),
        },
      },
    },
    localStorage: {
      getItem: (k) => mem.get(k) ?? null,
      setItem: (k, v) => mem.set(k, String(v)),
      removeItem: (k) => mem.delete(k),
    },
    dispatchEvent: () => true,
  };
  globalThis.CustomEvent ??= class {
    constructor(n) {
      this.type = n;
    }
  };
  try {
    mem.set(
      "rp:apple-health:v1",
      JSON.stringify({
        v: 1,
        ownerUserId: "alice",
        connectedAt: "x",
        lastReadAt: "then",
        nights: shortNights,
      }),
    );
    store.setAppleHealthAccount("alice");
    assert.equal(await store.refreshAppleHealth("alice"), null);
    assert.equal(mem.get("rp:apple-health:v1"), bob, "Bob's copy is kept and Alice's is not saved");
  } finally {
    delete globalThis.window;
  }
});

test("late Apple Health callbacks cannot reconnect after disconnect, logout or an account switch", async () => {
  const store = await load("src/lib/health/apple-health-store.ts");
  const mem = new Map();
  const plugin = {};
  globalThis.window = {
    Capacitor: {
      isNativePlatform: () => true,
      getPlatform: () => "ios",
      isPluginAvailable: () => true,
      Plugins: { RestPilotHealth: plugin },
    },
    localStorage: {
      getItem: (k) => mem.get(k) ?? null,
      setItem: (k, v) => mem.set(k, String(v)),
      removeItem: (k) => mem.delete(k),
    },
    dispatchEvent: () => true,
  };
  try {
    store.setAppleHealthAccount("alice");
    plugin.requestReadAuthorization = async () => {
      store.clearAppleHealth();
      return { requested: true };
    };
    plugin.readSamples = () => assert.fail("must not read after disconnect");
    await assert.rejects(store.connectAppleHealth("alice"), /cancelled/);
    assert.equal(mem.size, 0);
    plugin.requestReadAuthorization = async () => ({ requested: true });
    plugin.readSamples = async () => {
      store.setAppleHealthAccount(null);
      return { sleep: night };
    };
    await assert.rejects(store.connectAppleHealth("alice"), /cancelled/);
    assert.equal(mem.size, 0);
    store.setAppleHealthAccount("alice");
    plugin.readSamples = async () => {
      store.setAppleHealthAccount("bob");
      plugin.readSamples = async () => ({ sleep: [] });
      await store.connectAppleHealth("bob");
      return { sleep: night };
    };
    await assert.rejects(store.connectAppleHealth("alice"), /cancelled/);
    assert.equal(store.loadAppleHealth("alice"), null);
    assert.deepEqual(store.loadAppleHealth("bob").nights, []);
    assert.equal(JSON.parse(mem.get("rp:apple-health:v1")).ownerUserId, "bob");
  } finally {
    delete globalThis.window;
  }
});
