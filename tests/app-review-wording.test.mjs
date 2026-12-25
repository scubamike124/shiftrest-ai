// What an App Review reader meets inside the iPhone app: sources next to the
// health advice (1.4.1), no beta features (2.2), no promise of later ones (2.1).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const read = (p) => readFileSync(new URL("../" + p, import.meta.url), "utf8");

test("Profile links the research, the Safety Center and help", () => {
  const s = read("src/routes/profile.tsx");
  const after = s.slice(s.indexOf("{DISCLAIMER}"));
  for (const to of ["/science", "/safety", "/contact"]) assert.ok(after.includes(`to="${to}"`), to);
});

test("the experimental voice card is not offered in the app, but can still be switched off there", () => {
  const s = read("src/routes/settings.companion.tsx");
  const guard = s.indexOf('if (inNativeApp && provider !== "elevenlabs") return null;');
  assert.ok(guard > 0 && guard < s.indexOf("Voice (beta)"));
});

test("no beta or 'come later' wording reaches the app", () => {
  assert.match(read("src/routes/settings.skills.tsx"), /inNativeApp \? "Enable Skills" : "Enable Skills \(beta\)"/);
  assert.match(read("src/routes/companion.tsx"), /isNativeApp\(\)\s*\? "Choose how your Companion behaves\."\s*: "Foundation controls\. Advanced memory/);
});
