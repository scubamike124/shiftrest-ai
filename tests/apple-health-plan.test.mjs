// Apple Health in the recovery plan (iPhone app only).
// Rules: without Apple Health the plan is exactly what it was; with it, the
// phone's own view changes but nothing that can reach the AI does.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
process.env.TZ = "America/New_York";

async function load(entry) {
  const cache = path.join(root, "node_modules", ".cache");
  fs.mkdirSync(cache, { recursive: true });
  const out = path.join(fs.mkdtempSync(path.join(cache, "rp-ahp-")), "m.mjs");
  await build({
    entryPoints: [path.join(root, entry)], bundle: true, format: "esm", platform: "node", outfile: out,
    alias: { "@": path.join(root, "src") }, external: ["@supabase/*"], jsx: "automatic", logLevel: "silent",
  });
  return import(pathToFileURL(out).href);
}

const fixture = path.join(root, "node_modules", ".cache", "rp-ahp-entry.ts");
fs.mkdirSync(path.dirname(fixture), { recursive: true });
fs.writeFileSync(fixture, `
export * from "@/lib/health/device-insights";
export { computeInsights } from "@/lib/insights";
export { buildRecommendations } from "@/lib/recommendations";
export { DEFAULT_PREFS } from "@/lib/prefs";
`);
const M = await load(path.relative(root, fixture));

const now = new Date(2026, 11, 16, 10, 0, 0); // Wed 16 Dec 2026, 10:00 local
const shifts = [0, 1, 2, 3].map((day) => ({ id: `s${day}`, day, weekIndex: 0, start: 22 * 60, end: 6 * 60 }));
const prefs = { ...M.DEFAULT_PREFS, sleepHours: 8 };
const ymd = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
function nights(hours, hrv = () => 50) {
  return Array.from({ length: 7 }, (_, i) => {
    const d = new Date(now); d.setDate(d.getDate() - (6 - i));
    return { provider: "apple-health", date: ymd(d), sleepStart: "", sleepEnd: "", sleepDurationMin: hours * 60,
      sleepEfficiency: 0.9, deepMin: null, remMin: null, lightMin: null, awakeMin: 0, hrvMs: hrv(i), restingHr: 55 };
  });
}

test("without Apple Health the plan is the same calculation as before", () => {
  const before = M.computeInsights(shifts, prefs, now, [], null);
  for (const appleHealthNights of [undefined, null, []]) {
    const d = M.computeDeviceInsights({ shifts, prefs, now, appleHealthNights });
    assert.equal(d.source, null);
    assert.deepEqual(d.insights, before);
    assert.deepEqual(
      M.labelRecommendations(M.buildRecommendations(d.insights, prefs, now), d.source),
      M.buildRecommendations(before, prefs, now),
    );
  }
});

test("short Apple Health nights raise sleep debt on the phone and label the advice", () => {
  const base = M.computeInsights(shifts, prefs, now, [], null);
  const d = M.computeDeviceInsights({ shifts, prefs, now, appleHealthNights: nights(5) });
  assert.equal(d.source, "apple-health");
  assert.ok(d.insights.sleepDebtHours >= 3, `debt ${d.insights.sleepDebtHours}`);
  assert.ok(d.insights.sleepDebtHours > base.sleepDebtHours);
  assert.equal(d.appleHealthLastNight?.date, ymd(now));
  const recs = M.labelRecommendations(M.buildRecommendations(d.insights, prefs, now), d.source);
  const debtRec = recs.find((r) => /extra tonight/.test(r.title));
  assert.ok(debtRec, "sleep-debt advice present");
  assert.equal(debtRec.dataSource, M.APPLE_HEALTH_LABEL);
  assert.ok(recs.filter((r) => !r.basedOnWearable).every((r) => r.dataSource === undefined));
});

test("Apple Health never reaches what is sent to the AI", () => {
  const base = M.computeInsights(shifts, prefs, now, [], null);
  const d = M.computeDeviceInsights({ shifts, prefs, now, appleHealthNights: nights(5, (i) => (i < 4 ? 60 : 40)) });
  assert.equal(d.insights.contextString, base.contextString);
  assert.deepEqual(d.baseInsights, base);
  assert.doesNotMatch(d.insights.contextString, /apple/i);
});

test("Apple Health nights older than two weeks are ignored", () => {
  const old = nights(4).map((n) => ({ ...n, date: "2026-10-0" + (1 + Number(n.date.slice(-1)) % 9) }));
  const d = M.computeDeviceInsights({ shifts, prefs, now, appleHealthNights: old });
  assert.equal(d.source, null);
});
