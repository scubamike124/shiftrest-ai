// RestPilot Apple IAP follow-ups on #63: (1) /legal/subscription covers both
// billing paths and shows no website purchase link in the app; (2) the app
// keeps the server in step with the App Store; (3) the set-up document.
// Real code is run with mocked fetch/server fns. No network.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import vm from 'node:vm';
import test from 'node:test';
import ts from 'typescript';
import { loadTs } from './_load-ts.mjs';

const read = (p) => readFileSync(new URL('../' + p, import.meta.url), 'utf8');
const require = createRequire(import.meta.url);
const React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');

// ---- (1) legal pages, rendered for real --------------------------------------
// mode 'mounted-web' / 'mounted-app': the hook's value after mount.
// mode 'first-app' / 'first-web': the REAL hook, first render only (what the
// server HTML and hydration produce; effects do not run), in the app or not.
function loadRealNativeApp(inApp) {
  const js = ts.transpileModule(read('src/lib/native-app.ts'), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
  }).outputText;
  const module = { exports: {} };
  const win = inApp ? { Capacitor: { isNativePlatform: () => true } } : {};
  vm.compileFunction(js, ['module', 'exports', 'require', 'window', 'navigator'])(
    module, module.exports, (n) => { if (n === 'react') return React; if (n === './native-request') return loadTs('src/lib/native-request.ts'); throw new Error('unexpected ' + n); }, win, { userAgent: inApp ? 'RestPilotApp/1.0' : 'Safari' });
  return module.exports;
}
function renderPage(file, mode) {
  const js = ts.transpileModule(read(file), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
  }).outputText;
  const module = { exports: {} };
  let captured;
  const nativeApp = mode.startsWith('first')
    ? loadRealNativeApp(mode === 'first-app')
    : { useWebOnlyAfterMount: () => mode === 'mounted-web' };
  const mods = {
    'react/jsx-runtime': require('react/jsx-runtime'),
    '@tanstack/react-router': {
      createFileRoute: () => (opts) => { captured = opts; return opts; },
      Link: ({ to, children }) => React.createElement('a', { href: to }, children),
    },
    '@/components/legal/LegalLayout': { LegalLayout: ({ children }) => React.createElement('div', null, children) },
    '@/lib/legal/meta': { findLegalDoc: () => ({ title: 'Legal', summary: 's', path: '/legal/x' }) },
    '@/lib/native-app': nativeApp,
    '@/lib/entitlements/access-copy': { VOICE_OFFER: 'spoken answers and live voice conversations' },
    '@/components/legal/SubscriptionTermsLink': { SubscriptionTermsLink: () => 'Subscription Terms' },
  };
  vm.compileFunction(js, ['module', 'exports', 'require'])(module, module.exports, (n) => { if (n in mods) return mods[n]; throw new Error('unexpected ' + n); });
  return renderToStaticMarkup(React.createElement(captured.component));
}
const renderLegal = (mode) => renderPage('src/routes/legal.subscription.tsx', mode);
const renderTerms = (mode) => renderPage('src/routes/legal.terms.tsx', mode);
const text = (html) => html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');

for (const mode of ['mounted-web', 'mounted-app', 'first-app', 'first-web']) {
  test(`/legal/subscription (${mode}) covers App Store and website billing`, () => {
    const t = text(renderLegal(mode));
    assert.match(t, /billed by Apple through the App Store/);
    assert.match(t, /Settings → your name → Subscriptions/);
    assert.match(t, /reportaproblem\.apple\.com/);
    assert.match(t, /cancelled at least 24 hours before the end of the current period/);
    assert.match(t, /Payment is charged to your Apple Account at confirmation of purchase/);
    assert.match(t, /Stripe/); // existing website subscribers
    assert.match(t, /USD 7\.99\/month/);
    assert.match(t, /USD 49\.99\/year/);
    assert.match(t, /Lifetime plan has been permanently discontinued/);
  });
}

test('/legal/subscription: after mount the website shows the pricing link and account-settings wording', () => {
  const web = renderLegal('mounted-web');
  assert.match(web, /href="\/pricing"/);
  assert.match(web, /cancel any time from your account settings/);
});

// Includes the first render: that is what the server HTML and hydration show,
// and an app user must never see website purchase wording, even briefly.
for (const mode of ['mounted-app', 'first-app', 'first-web']) {
  test(`/legal/subscription (${mode}): no website pricing/purchase link or website-only cancel wording`, () => {
    const app = renderLegal(mode);
    assert.doesNotMatch(app, /href="\/(pricing|paywall|checkout)/);
    assert.doesNotMatch(app, /href="https?:\/\/(?!reportaproblem\.apple\.com)/);
    assert.doesNotMatch(text(app), /pricing page|buy on our website|subscribe on our website|account settings/i);
    assert.match(text(app), /The price is shown before you subscribe/);
  });
}

for (const mode of ['mounted-app', 'first-app', 'first-web']) {
  test(`/legal/terms (${mode}): no link to /pricing`, () => {
    const t = renderTerms(mode);
    assert.doesNotMatch(t, /href="\/(pricing|paywall)"/);
    assert.doesNotMatch(text(t), /pricing page/);
    assert.match(text(t), /as described in our Subscription Terms/);
  });
}
test('/legal/terms: after mount the website keeps its pricing page link', () => {
  const t = renderTerms('mounted-web');
  assert.match(t, /href="\/pricing"/);
  assert.match(text(t), /as described on our pricing page and in our Subscription Terms/);
});

test('/legal pages source: use the first-render-safe hook, not useIsNativeApp', () => {
  for (const f of ['src/routes/legal.subscription.tsx', 'src/routes/legal.terms.tsx']) {
    assert.match(read(f), /useWebOnlyAfterMount\(\)/);
    assert.doesNotMatch(read(f), /useIsNativeApp/);
  }
  assert.doesNotMatch(read('src/routes/legal.subscription.tsx'), /Subscriptions are processed by our payment provider \(currently\s+Stripe\)\. By subscribing/);
});

// ---- (2) keeping in step with the App Store: behaviour in app-store-client.test.mjs
test('it is wired: root mounts it for signed-in people; it listens to opening, coming to the front and Apple, and sells nothing', () => {
  const root = read('src/routes/__root.tsx');
  assert.match(root, /\{signedIn && <StoreEntitlementResync \/>\}/);
  const c = read('src/components/subscription/StoreEntitlementResync.tsx');
  assert.match(c, /syncMyStoreEntitlement\(\{ data: purchases \}\)/);
  assert.match(c, /visibilitychange/);
  assert.match(c, /onStoreChanged\(run\)/);
  assert.doesNotMatch(c, /buy\(|restoreStore|checkout|createCheckout|\/pricing/);
});

test('/legal/subscription describes the free 24 hours and no trial that turns into a charge', () => {
  const t = text(renderLegal('mounted-app'));
  assert.match(t, /once, for 24 hours/);
  assert.match(t, /no payment details, nothing is charged and nothing renews/);
  assert.match(t, /one-way code made from your email address/);
  assert.doesNotMatch(t, /when an eligible free trial ends|At the end of the trial, your plan will auto-renew/);
});

// ---- (3) the set-up document ------------------------------------------------
test('APPLE-IAP-SETUP states the order, the way back and that no key or secret is needed', () => {
  const doc = read('docs/restpilot-upgrade-2026-11/APPLE-IAP-SETUP.md');
  for (const s of [/2026-12-25-premium\.sql[\s\S]*Publish/, /api\/public\/app-store\/notifications/, /No secret and no key/, /IAP_ENABLED=false/, /IAP_HONOR_SANDBOX=false/, /premium-rollback\.sql/]) assert.match(doc, s);
  assert.doesNotMatch(doc, /REVENUECAT_|appl_/);
});
