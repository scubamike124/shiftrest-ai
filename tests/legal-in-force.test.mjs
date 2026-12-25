// The legal pages are the terms in force, not a draft with blanks (App Review 2.1, 5.1.1).
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import test from "node:test";

test("no legal page is marked as a draft or leaves a blank for counsel", () => {
  const dir = new URL("../src/routes/", import.meta.url);
  const files = readdirSync(dir).filter((f) => f.startsWith("legal.")).map((f) => new URL(f, dir));
  files.push(new URL("../src/components/legal/LegalLayout.tsx", import.meta.url));
  for (const f of files)
    assert.doesNotMatch(readFileSync(f, "utf8"), /attorney review|by (qualified\s+)?counsel|draft template|\[<em>/i, String(f));
});
