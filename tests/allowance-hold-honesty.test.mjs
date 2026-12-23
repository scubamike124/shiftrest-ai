// The meter must not promise a voice reply the server will refuse (owner symptom: "AI allowance used up"
// while the meter still showed a percentage). /api/ai reserves AI_COACH_HOLD_UNITS before a reply starts,
// so below that many units a new reply is refused. Limits, caps and holds are UNCHANGED; only the wording.
import assert from "node:assert/strict";
import test from "node:test";
import { makeLoader, read } from "./_ai-route-harness.mjs";

const A = () => makeLoader({}, { Response, setTimeout, clearTimeout, console })("src/lib/ai/allowance.ts");
const NOW = Date.parse("2026-12-23T12:00:00.000Z");
const snap = (remaining, extra = {}) => ({
  unlimited: false, role: null, plan: "capped", remaining, cap: 15000, windowHours: 24,
  nextFreeAt: new Date(NOW + 2 * 3_600_000).toISOString(), nextFreeUnits: 3000, state: "low", checkedAt: new Date(NOW).toISOString(),
  ...extra,
});
const view = (s) => A().meterView({ status: "ready", snapshot: s }, { now: NOW, timeZone: "UTC", locale: "en-US" });

test("the hold constants are exactly the numbers /api/ai has always reserved", () => {
  const a = A();
  assert.equal(a.AI_COACH_HOLD_UNITS, 2200);
  assert.equal(a.AI_CARD_HOLD_UNITS, 1800);
  const route = read("src/routes/api/ai.ts");
  assert.match(route, /body\.intent === "coach" \? AI_COACH_HOLD_UNITS : AI_CARD_HOLD_UNITS/);
  assert.doesNotMatch(route, /\b2200\b|\b1800\b/, "no second copy of the numbers in the route");
});

test("limits are untouched: 15,000 default and 500,000 subscribed", () => {
  const a = A();
  assert.equal(a.AI_ALLOWANCE_DEFAULT_CAP, 15000);
  assert.equal(a.AI_ALLOWANCE_SUBSCRIBED_CAP, 500000);
});

test("less than one reply's hold left: the meter says a new voice reply cannot start, with the time more frees up", () => {
  const m = view(snap(1900));
  assert.match(m.label, /13% left/);
  assert.match(m.detail, /Not enough left to start a new voice reply/);
  assert.match(m.detail, /More frees up at/);
  assert.equal(m.tone, "low");
});

test("exactly one hold or more left: the old wording (no new warning)", () => {
  for (const left of [2200, 2201, 9000]) assert.doesNotMatch(view(snap(left)).detail, /Not enough left/, String(left));
});

test("used up still reads 'used up for now'; unlimited is unchanged", () => {
  assert.match(view(snap(0, { state: "exhausted" })).label, /used up for now/);
  assert.match(view({ ...snap(null), unlimited: true, role: "tester", plan: "unlimited", state: "unlimited" }).label, /Unlimited \(tester\)/);
});
