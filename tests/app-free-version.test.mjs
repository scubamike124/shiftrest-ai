// First App Store version: a free app. Nothing in it mentions a plan, a price
// or a purchase (Guideline 3.1.1); the website is unchanged.
import test from "node:test";
import { assert, read } from "./_native-harness.mjs";
import { loadTs } from "./_load-ts.mjs";

test("the Subscription Terms are listed on the website, not in the app", () => {
  const { LEGAL_DOCS, listedLegalDocs } = loadTs("src/lib/legal/meta.ts");
  assert.equal(listedLegalDocs(false), LEGAL_DOCS);
  const app = listedLegalDocs(true);
  assert.equal(app.length, LEGAL_DOCS.length - 1);
  assert.ok(!app.some((d) => d.slug === "subscription"));
  for (const slug of ["terms", "privacy", "disclaimers"]) assert.ok(app.some((d) => d.slug === slug), slug);
  for (const f of ["src/components/site/SiteFooter.tsx", "src/components/legal/LegalLayout.tsx", "src/routes/legal.index.tsx"]) {
    assert.match(read(f), /listedLegalDocs\(/, f);
    assert.doesNotMatch(read(f), /\bLEGAL_DOCS\b/, f);
  }
});

test("documents shown in the app name the Subscription Terms without a link", () => {
  for (const f of ["terms", "regional", "electronic-consent"]) {
    const src = read(`src/routes/legal.${f}.tsx`);
    assert.match(src, /<SubscriptionTermsLink \/>/, f);
    assert.doesNotMatch(src, /to="\/legal\/subscription"/, f);
  }
  assert.match(read("src/components/legal/SubscriptionTermsLink.tsx"), /useIsNativeApp\(\) \? \(\s*<>Subscription Terms<\/>/);
});
