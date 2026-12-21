import {test} from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";

const route = name => readFileSync(new URL(`../src/routes/${name}.tsx`, import.meta.url), "utf8");

test("signed-in launch, verification and recovery default to Companion", () => {
  assert.match(route("__root"), /signedIn && pathname === "\/"\) \{\s*navigate\(\{ to: "\/companion", replace: true/);
  const auth = route("auth");
  assert.match(auth, /SAFE_RETURNS\.has\(path\) \? raw : "\/companion"/);
  assert.match(auth, /if \(!raw\) return "\/companion"/);
  assert.match(route("auth.callback"), /get\("next"\) \|\| "\/companion"/);
  assert.match(route("reset-password"), /navigate\(\{ to: "\/companion"/);
});

test("brief generation is deferred until requested or linked", () => {
  assert.match(route("companion"), /showBrief \|\| search.period \|\| forcedMorning\(\) \? \(\s*<DailyBrief/);
});
