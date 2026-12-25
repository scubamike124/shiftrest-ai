// The Subscription Terms in the iPhone app: shown wherever the build sells Premium through Apple
// (Guideline 3.1.2 asks for working links at the purchase), absent in a build that does not sell (3.1.1).
import test from "node:test";
import { assert, read } from "./_native-harness.mjs";
import { createElement as h } from "react";
import * as jsx from "react/jsx-runtime";
import { renderToStaticMarkup } from "react-dom/server";
import { makeLoader } from "./_ai-route-harness.mjs";
import { loadTs } from "./_load-ts.mjs";

const inApp = (sells) => ({
  "@/lib/native-app": { useIsNativeApp: () => true },
  "@/lib/entitlements/iap-bridge": { iapAvailable: () => sells },
});

test("the Subscription Terms are listed on the website and in an app that sells, not in one that does not", () => {
  const { LEGAL_DOCS, listedLegalDocs } = loadTs("src/lib/legal/meta.ts");
  assert.equal(listedLegalDocs(false), LEGAL_DOCS);
  assert.equal(listedLegalDocs(true, true), LEGAL_DOCS);
  const app = listedLegalDocs(true);
  assert.equal(app.length, LEGAL_DOCS.length - 1);
  assert.ok(!app.some((d) => d.slug === "subscription"));
  for (const slug of ["terms", "privacy", "disclaimers"])
    assert.ok(
      app.some((d) => d.slug === slug),
      slug,
    );
  for (const f of [
    "src/components/site/SiteFooter.tsx",
    "src/components/legal/LegalLayout.tsx",
    "src/routes/legal.index.tsx",
  ]) {
    assert.match(read(f), /listedLegalDocs\([^;]*iapAvailable\(\)\)/, f);
    assert.doesNotMatch(read(f), /\bLEGAL_DOCS\b/, f);
  }
});

test("other documents link to the Subscription Terms where the app sells, and only name them where it does not", () => {
  for (const f of ["terms", "regional", "electronic-consent"]) {
    const src = read(`src/routes/legal.${f}.tsx`);
    assert.match(src, /<SubscriptionTermsLink \/>/, f);
    assert.doesNotMatch(src, /to="\/legal\/subscription"/, f);
  }
  const Link = ({ to, children }) => h("a", { href: to }, children);
  const shown = (sells) => {
    const { SubscriptionTermsLink } = makeLoader({
      "@tanstack/react-router": { Link },
      "react/jsx-runtime": jsx,
      ...inApp(sells),
    })("src/components/legal/SubscriptionTermsLink.tsx");
    return renderToStaticMarkup(h(SubscriptionTermsLink));
  };
  assert.equal(shown(true), '<a href="/legal/subscription">Subscription Terms</a>');
  assert.equal(shown(false), "Subscription Terms");
});

test("the app's purchase screen links to the terms, the subscription terms and the privacy policy, and each page opens there", () => {
  const src = read("src/components/subscription/NativeSubscription.tsx");
  const block = src.slice(src.indexOf("function PurchaseTerms("));
  const links = [...block.slice(0, block.indexOf("\n}\n")).matchAll(/to="([^"]+)"/g)].map(
    (m) => m[1],
  );
  assert.deepEqual(links, ["/legal/terms", "/legal/subscription", "/legal/privacy"]);
  assert.match(src, /<PurchaseTerms \/>/);
  const { isWebsiteOnlyPath, appPageRedirect } = loadTs("src/lib/native-request.ts");
  for (const p of links) {
    assert.equal(isWebsiteOnlyPath(p, true), false, p);
    const request = new Request("https://restpilotai.com" + p, {
      headers: { "user-agent": "RestPilotApp/1.0" },
    });
    assert.equal(appPageRedirect(request), null, p);
  }
});
