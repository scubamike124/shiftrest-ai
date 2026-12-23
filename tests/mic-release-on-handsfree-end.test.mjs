// Acceptance step 5 (release notes): "Stop hands-free: the orange mic indicator must go off."
// Before: only the allowance stop closed the microphone stream; every other end of a session left the
// MediaStream parked with its track merely disabled (useMicRecorder.pauseGraph). Source checks (the page
// cannot be rendered offline); the recorder's own release() is covered by tests/mic-recorder.test.ts.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const page = readFileSync("src/routes/companion.tsx", "utf8");

test("every non-user stop of hands-free releases the stream after discarding the capture", () => {
  assert.match(
    page,
    /if \(reason !== "user"\) micApiRef\.current\.cancel\(\);[\s\S]{0,700}else if \(reason !== "user"\) micApiRef\.current\.release\(\);/,
  );
});

test("a user tap that ends hands-free releases the stream only AFTER the open capture was finalized", () => {
  const i = page.indexOf("async function handlePushToTalk()");
  const body = page.slice(i, i + 1400);
  const stop = body.indexOf('loop.stop("user")');
  const fin = body.indexOf("await micStop()");
  const rel = body.indexOf("micApiRef.current.release()");
  assert.ok(stop > 0 && fin > stop && rel > fin, "stop -> finalize capture -> release, in that order");
  assert.ok(rel < body.indexOf("return;", rel) + 1);
});

test("single tap-to-talk turns are untouched (no extra stream churn per turn)", () => {
  const i = page.indexOf('if (micState === "listening") {');
  const body = page.slice(i, i + 200);
  assert.doesNotMatch(body, /release\(\)/);
});
