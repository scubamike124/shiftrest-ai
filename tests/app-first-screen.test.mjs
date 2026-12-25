// The iPhone app opens on sign-in (or Home), never on the marketing pages
// (App Review 4.2), and never shows the page that offers the business for sale.
import test from "node:test";
import { assert, read, loadNativeApp, APP_UA, SAFARI_UA } from "./_native-harness.mjs";
import { loadTs } from "./_load-ts.mjs";

test("the website-only pages are exactly the marketing pages and the sale page; the plans and their terms follow whether the app sells", () => {
  const { isWebsiteOnlyPath } = loadNativeApp();
  for (const p of ["/", "/features", "/for-sale", "/for-sale/"]) assert.equal(isWebsiteOnlyPath(p), true, p);
  for (const p of ["/auth", "/dashboard", "/legal/privacy", "/science", "/safety", "/contact", "/auth/callback"])
    assert.equal(isWebsiteOnlyPath(p), false, p);
  for (const p of ["/pricing", "/paywall", "/legal/subscription"]) {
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

test("the server answers the app with a redirect, never with the marketing page; browsers get the page", () => {
  const { appPageRedirect } = loadTs("src/lib/native-request.ts");
  const req = (path, ua, method = "GET") =>
    new Request("https://restpilotai.com" + path, { method, headers: { "user-agent": ua } });
  for (const p of ["/", "/features", "/for-sale", "/?utm=x"]) {
    assert.equal(appPageRedirect(req(p, APP_UA)), "/dashboard", p);
    assert.equal(appPageRedirect(req(p, SAFARI_UA)), null, p);
  }
  for (const p of ["/pricing", "/paywall", "/legal/subscription"])
    assert.equal(appPageRedirect(req(p, APP_UA)), null, `${p}: left to the page, which knows whether the app sells`);
  assert.equal(appPageRedirect(req("/dashboard", APP_UA)), null, "no loop");
  assert.equal(appPageRedirect(req("/auth", APP_UA)), null);
  assert.equal(appPageRedirect(req("/", APP_UA, "POST")), null);
  const start = read("src/start.ts");
  assert.match(start, /"cache-control": "private, no-store"/);
  assert.match(start, /requestMiddleware: \[[^\]]*appPageMiddleware,?\s*\]/);
});
