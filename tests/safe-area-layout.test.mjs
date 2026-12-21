// iPhone app (Capacitor WKWebView, viewport-fit=cover): nothing may draw under the
// status bar / notch or the home indicator. These are source checks of the layout
// rules, not a render test on a phone.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

const read = (p) => readFileSync(p, "utf8");
const root = read("src/routes/__root.tsx");
const css = read("src/styles.css");

function walk(dir, out = []) {
  for (const n of readdirSync(dir)) {
    const p = join(dir, n);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (p.endsWith(".tsx")) out.push(p);
  }
  return out;
}

test("the page draws under the status bar (viewport-fit=cover), so insets must be honoured", () => {
  assert.match(root, /viewport-fit=cover/);
});

test("a status-bar scrim covers exactly the top inset on every route, above sticky headers, below dialogs", () => {
  const rule = css.match(/\.status-bar-scrim\s*\{([^}]*)\}/);
  assert.ok(rule, "scrim rule exists");
  assert.match(rule[1], /position:\s*fixed/);
  assert.match(rule[1], /height:\s*env\(safe-area-inset-top,\s*0px\)/);
  assert.match(rule[1], /pointer-events:\s*none/);
  const z = Number(rule[1].match(/z-index:\s*(\d+)/)?.[1]);
  assert.ok(z > 10 && z < 50, `scrim z-index ${z} must sit above z-10 page headers and below z-50 dialogs`);
  // rendered once at the root, outside the per-surface wrappers
  assert.match(root, /className="status-bar-scrim"/);
  assert.ok(root.indexOf("status-bar-scrim") < root.indexOf('surface === "marketing"'));
});

test("every surface pads the top inset (marketing header, app column, bare pages)", () => {
  assert.match(read("src/components/site/SiteHeader.tsx"), /pt-\[env\(safe-area-inset-top/);
  assert.match(root, /flex min-h-dvh min-w-0 flex-1 flex-col[^"]*pt-\[env\(safe-area-inset-top\)\]/);
  assert.match(root, /<div className="min-h-dvh pt-\[env\(safe-area-inset-top,0px\)\]/);
});

test("no sticky/fixed top-0 element ignores the inset", () => {
  // AppSidebar: lg+ only (no inset on desktop). SiteHeader pads the inset inside itself (checked above).
  const allowed = new Set(["src/components/site/AppSidebar.tsx", "src/components/site/SiteHeader.tsx"]);
  const bad = [];
  for (const f of walk("src")) {
    if (allowed.has(f)) continue;
    const lines = read(f).split("\n");
    lines.forEach((l, i) => {
      if (/\bsticky top-0\b/.test(l)) bad.push(`${f}:${i + 1} sticky top-0`);
      if (/\bfixed\b[^"`]*\binset-x-0 top-0\b/.test(l) && !/safe-area-inset-top/.test(l)) bad.push(`${f}:${i + 1} fixed top-0`);
    });
  }
  assert.deepEqual(bad, []);
  assert.match(read("src/routes/companion.tsx"), /sticky top-\[env\(safe-area-inset-top,0px\)\]/);
  assert.match(read("src/routes/coach.tsx"), /sticky top-\[env\(safe-area-inset-top,0px\)\]/);
});

test("sheets keep the inset whatever padding the caller passes; the preview banner pads it", () => {
  const sheet = read("src/components/ui/sheet.tsx");
  const variants = sheet.slice(sheet.indexOf("const sheetVariants"), sheet.indexOf("const INSET_EDGE"));
  // not padding: tailwind-merge drops it when a caller passes p-0 / pt-6 / pb-8
  assert.doesNotMatch(variants, /safe-area-inset/);
  assert.match(sheet, /env\(safe-area-inset-top, 0px\)/);
  assert.match(sheet, /env\(safe-area-inset-bottom, 0px\)/);
  // inline style, merged AFTER the caller's style so it cannot be overridden
  assert.match(sheet, /style=\{\{ \.\.\.style, \.\.\.sheetInsetStyle\(side\) \}\}/);
  assert.match(sheet, /case "top":\s*return \{ borderTop: top \}/);
  assert.match(sheet, /case "bottom":\s*return \{ borderBottom: bottom \}/);
  assert.match(sheet, /default:\s*return \{ borderTop: top, borderBottom: bottom \}/);
  // every caller: none re-adds the inset itself (it would count twice) or removes borders on the inset edges
  const callers = walk("src").filter((f) => f !== "src/components/ui/sheet.tsx" && /<SheetContent/.test(read(f)));
  assert.ok(callers.length >= 6, `found ${callers.length} SheetContent callers`);
  for (const f of callers) {
    for (const m of read(f).matchAll(/<SheetContent[\s\S]*?>/g)) {
      assert.doesNotMatch(m[0], /safe-area-inset/, `${f} adds its own inset`);
      assert.doesNotMatch(m[0], /\bborder-0\b|\bborder-[tb]-0\b/, `${f} removes the sheet borders`);
    }
  }
  assert.match(read("src/components/pwa/PreviewWarningBanner.tsx"), /pt-\[calc\(0\.75rem\+env\(safe-area-inset-top/);
});

test("bottom: fixed bottom bars clear the home indicator and the tab bar", () => {
  assert.match(read("src/components/BottomNav.tsx"), /fixed bottom-0[^"]*pb-\[env\(safe-area-inset-bottom\)\]/);
  assert.match(read("src/components/pwa/UpdateBanner.tsx"), /bottom-\[calc\(1rem\+env\(safe-area-inset-bottom\)\+var\(--app-bottom-nav/);
  assert.match(read("src/components/legal/CookieBanner.tsx"), /safe-area-inset-bottom/);
  assert.match(read("src/routes/coach.tsx"), /sticky bottom-0[^"]*pb-\[calc\(env\(safe-area-inset-bottom\)/);
  // Save buttons used to sit behind the tab bar (bottom-3 < 61px bar).
  for (const f of ["src/routes/settings.morning.tsx", "src/routes/settings.companion.tsx"]) {
    const src = read(f);
    assert.doesNotMatch(src, /sticky bottom-3\b/);
    assert.match(src, /sticky bottom-\[calc\(0\.75rem\+var\(--app-bottom-nav,0px\)\+env\(safe-area-inset-bottom,0px\)\)\]/);
  }
});

test("desktop is unchanged: insets are 0 there, the scrim collapses, the dock stays lg-only", () => {
  assert.match(css, /height:\s*env\(safe-area-inset-top,\s*0px\)/);
  assert.match(read("src/components/companion/CompanionDock.tsx"), /hidden[^"]*lg:flex/);
});
