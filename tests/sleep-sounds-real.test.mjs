// Every sleep sound that is shown, named by the coach or asked for by voice can really be played.
import assert from "node:assert/strict";
import test from "node:test";
import { makeLoader, read } from "./_ai-route-harness.mjs";

const { TRACKS, PRESETS } = makeLoader()("src/lib/sounds/catalog.ts");

test("no sound card without a sound, and no preset with a missing one", () => {
  assert.ok(TRACKS.length >= 8);
  for (const t of TRACKS) assert.ok(t.kind === "synth" || t.src, t.slug);
  const known = new Set(TRACKS.map((t) => t.slug));
  for (const p of PRESETS) for (const t of p.tracks) assert.ok(known.has(t.slug), `${p.slug}: ${t.slug}`);
  assert.doesNotMatch(read("src/routes/sleep.tsx"), /Coming soon|Soon</);
});

test("the coach promises only these sounds, and a request for another one starts nothing", () => {
  const line = read("src/lib/ai/prompts.server.ts").match(/You CAN play sleep sounds.*/)[0];
  assert.doesNotMatch(line, /thunder|fireplace|forest|crickets|music/);
  const { parseIntent } = makeLoader()("src/lib/voice/intent-router.ts");
  assert.equal(parseIntent("play rain").intent.slug, "rain");
  assert.notEqual(parseIntent("play the fireplace").intent.kind, "play_track");
});
