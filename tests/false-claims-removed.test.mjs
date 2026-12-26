// Statements that were not true of the product, corrected for App Review
// (Guidelines 1.4.1 and 2.3.1): they must not come back by accident.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const read = (p) => readFileSync(new URL("../" + p, import.meta.url), "utf8");

test("no page claims to wake you at a chosen sleep stage: the alarm code uses exact times only", () => {
  const files = [
    "src/routes/science.tsx",
    "src/lib/notifications/copy.ts",
    "src/components/LongClock.tsx",
    "src/routes/index.tsx",
    "src/routes/safety.tsx",
  ];
  for (const f of files)
    assert.doesNotMatch(
      read(f),
      /lightest (sleep )?moment|bias your wake|toward the end of a cycle|aligned to end of a sleep cycle/i,
      f,
    );
  assert.match(read("src/components/SmartAlarmCard.tsx"), /exact-time-only/);
});

test("/science does not equate RestPilot with clinical practice", () => {
  const s = read("src/routes/science.tsx");
  assert.doesNotMatch(s, /framework we use is the same one|occupational sleep-medicine practice|aren't generated advice/);
  assert.match(s, /Not a medical device/);
  assert.match(s, /can be wrong/);
});

test("the home page carries no testimonials without a source", () => {
  const s = read("src/routes/index.tsx");
  assert.doesNotMatch(s, /Testimonials|What people say|ICU RN, Boston|Devin ·|Priya ·/);
});

test("no page offers a wearable connection or a wake-up that does not exist, or denies keeping records", () => {
  // Fitbit and Oura cannot be newly connected (src/components/WearableCard.tsx); the privacy policy says so.
  for (const f of ["index", "features", "pricing", "health"])
    assert.doesNotMatch(
      read(`src/routes/${f}.tsx`),
      /wearable sync|Fitbit & Oura sync|Fitbit and Oura today|Connect a wearable|wake you at the right time|No retention games/i,
      f,
    );
});

test("the marketing pages promise only what the app does, and call sample figures an example", () => {
  const page = (f) => read(`src/routes/${f}.tsx`).replace(/\s+/g, " ");
  const home = page("index");
  // No drowsiness or alertness forecast, live traffic, conflict check or moved appointments.
  assert.doesNotMatch(
    home,
    /alertness|drowsiness|danger zone|pull over|traffic spiked|espresso|dentist|auto-fix|flags overlap/i,
  );
  assert.doesNotMatch(
    home,
    /refreshed every hour|half-life|confidence 0|Decisions automated|Sleep recovered|on her behalf/i,
  );
  assert.doesNotMatch(home, /Oura/);
  assert.doesNotMatch(home, /corner of every screen|anywhere in the app|Checks in before bed|jet, ocean/i);
  for (const sample of [/Your dashboard · example/, /An example: Tuesday/, /example week/, /Example · Tue/])
    assert.match(home, sample);
  assert.doesNotMatch(
    page("features"),
    /Every time you open the app|warns when they collide|jet lag|pre-stretch/i,
  );
  assert.doesNotMatch(page("contact"), /one business day/i);
  assert.doesNotMatch(page("for-sale"), /TTS \(ElevenLabs\)/);
  assert.doesNotMatch(page("legal.security"), /backup/i);
});

test("home and science: a free account as it is, and only sleep data that can be connected", () => {
  for (const f of ["index", "science", "features"])
    assert.doesNotMatch(read(`src/routes/${f}.tsx`), /14[- ]day|14 days|free trial|Priority AI/i, f);
  assert.doesNotMatch(read("src/routes/science.tsx"), /Oura|Fitbit/);
});

test("nobody is told when copies in the provider's backups are gone: we cannot prove a day", () => {
  for (const f of ["src/routes/legal.privacy.tsx", "src/routes/profile.tsx", "src/lib/account.functions.ts"])
    assert.doesNotMatch(read(f), /Rolling 30|backups[^.]{0,40}30 days|within 30 days/i, f);
  assert.match(read("src/routes/legal.privacy.tsx"), /removed at once/);
});
