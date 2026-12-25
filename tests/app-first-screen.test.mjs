// The iPhone app opens on sign-in (or Home), never on the marketing pages
// (App Review 4.2), and never shows the page that offers the business for sale.
import test from "node:test";
import { assert, read, loadNativeApp } from "./_native-harness.mjs";

test("the website-only pages are exactly the marketing pages, the sale page and the subscription terms", () => {
  const { isWebsiteOnlyPath } = loadNativeApp();
  for (const p of ["/", "/features", "/for-sale", "/for-sale/", "/legal/subscription"]) assert.equal(isWebsiteOnlyPath(p), true, p);
  for (const p of ["/auth", "/dashboard", "/legal/privacy", "/science", "/safety", "/contact", "/auth/callback"])
    assert.equal(isWebsiteOnlyPath(p), false, p);
  for (const p of ["/pricing", "/paywall"]) {
    assert.equal(isWebsiteOnlyPath(p, false), true, `${p} in the free app`);
    assert.equal(isWebsiteOnlyPath(p, true), false, `${p} once the app sells`);
  }
});

test("in the app those pages go to Home, whose guard shows sign-in, and are not rendered meanwhile", () => {
  const root = read("src/routes/__root.tsx");
  assert.match(root, /const websiteOnlyInApp = useIsNativeApp\(\) && isWebsiteOnlyPath\(pathname, iapAvailable\(\)\);/);
  assert.match(root, /if \(websiteOnlyInApp\) navigate\(\{ to: "\/dashboard", replace: true \}\);/);
  assert.match(root, /surface === "marketing" && !websiteOnlyInApp && \(/);
  assert.match(root, /surface === "app" && !websiteOnlyInApp && \(/);
  assert.match(read("src/routes/dashboard.tsx"), /beforeLoad: requireSession/);
  assert.match(read("src/lib/require-session.ts"), /to: "\/auth"/);
});

test("no link in the app leads to the sale page or the features page; the website keeps both", () => {
  const footer = read("src/components/site/SiteFooter.tsx");
  assert.match(footer, /\{!inNativeApp && \(\s*<>\s*<Link to="\/for-sale"/);
  assert.match(footer, /inNativeApp \? \[\] : \[\{ to: "\/features"/);
  assert.match(read("src/routes/science.tsx"), /<WebOnly>\s*<Link\s+to="\/features"/);
});
