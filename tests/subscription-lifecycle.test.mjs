// The subscription lifecycle across Stripe and the App Store, as the screens and the checkout see it:
// (b) cancellation, (c) duplicate prevention, existing lifetime purchasers. IO is mocked, no network.
// Apple's side of it (purchase, restore, refund, renewal, ownership) runs on the real SQL in app-store-server.test.mjs.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import vm from 'node:vm';
import test from 'node:test';
import { loadTs } from './_load-ts.mjs';
import { loadTs as loadTsForReturnUrl } from './_load-ts.mjs';
const loadReturnUrlGuard = () => loadTsForReturnUrl('src/lib/billing-return-url.ts');

const storeSwitch = loadTs('src/lib/entitlements/store-switch.ts');
const merge = loadTs('src/lib/entitlements/merge.ts', { modules: { './store-switch': storeSwitch } });
const policy = loadTs('src/lib/entitlements/paywall-policy.ts');
const sync = loadTs('src/lib/entitlements/store-errors.ts');


const ALICE = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const BOB = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const DAY = 86_400_000;
const iso = (ms) => new Date(ms).toISOString();

// ---- a small world: the rows both channels leave in the database ------------
function world() {
  const now = Date.now();
  const storeRows = new Map(); // user -> public.store_entitlements rows
  const stripeRows = new Map(); // user -> public.subscriptions rows
  const rowsFor = (user) => storeRows.get(user) ?? [];
  return {
    now, stripeRows, rowsFor,
    apple: (user, plan = 'monthly', o = {}) => storeRows.set(user, [{ user_id: user, environment: 'live', plan, period_type: 'normal',
      expires_at: iso(now + 30 * DAY), grace_expires_at: null, will_renew: true, management_url: null, ...o }]),
    entitlement: (user, at = now) => merge.mergeEntitlements(stripeRows.get(user) ?? [], rowsFor(user), {
      stripeEnvironment: 'live', appleEnvironments: merge.appleEnvironmentsFrom({}), now: at }),
  };
}

test('(b) cancellation: Stripe cancel-at-period-end keeps access until the period ends, then revokes', () => {
  const w = world();
  const end = w.now + 12 * DAY;
  w.stripeRows.set(ALICE, [{ status: 'active', price_id: 'restpilot_monthly', current_period_end: iso(end), cancel_at_period_end: true, environment: 'live' }]);
  const e = w.entitlement(ALICE);
  assert.equal(e.active, true); assert.equal(e.source, 'stripe'); assert.equal(e.willRenew, false); assert.equal(e.expiresAt, end);
  assert.equal(w.entitlement(ALICE, end + 1).active, false);
});

test('(b) cancellation: Stripe subscription deleted (status canceled) honors the paid-through date, then revokes', () => {
  const w = world();
  const end = w.now + 3 * DAY;
  w.stripeRows.set(ALICE, [{ status: 'canceled', price_id: 'restpilot_annual', current_period_end: iso(end), cancel_at_period_end: false, environment: 'live' }]);
  assert.equal(w.entitlement(ALICE).active, true);
  assert.equal(w.entitlement(ALICE, end + 1).active, false);
  w.stripeRows.set(BOB, [{ status: 'canceled', price_id: 'restpilot_annual', current_period_end: iso(w.now - 1), cancel_at_period_end: false, environment: 'live' }]);
  assert.equal(w.entitlement(BOB).active, false, 'already past period end: no access');
});

// ============================ (c) DUPLICATE PREVENTION =======================
const decide = (surface, entitlement, o = {}) => policy.decidePaywall({ surface, iapAvailable: surface === 'ios', storefront: 'USA',
  usExternalLinkEnabled: false, webCheckoutEnabled: surface === 'web', entitlement, ...o });

test('(c) duplicates: a Stripe-active user in the app sees status, no buy button', () => {
  const w = world();
  w.stripeRows.set(ALICE, [{ status: 'active', price_id: 'restpilot_monthly', current_period_end: iso(w.now + 9 * DAY), cancel_at_period_end: false, environment: 'live' }]);
  const d = decide('ios', w.entitlement(ALICE));
  assert.equal(d.view, 'status'); assert.equal(d.purchase, null); assert.equal(d.externalPurchaseLink, false);
});

test('(c) duplicates: a Stripe-active user is recognized in the app even when this build has no Stripe environment configured', () => {
  const status = merge.statusStripeEnvironment({});
  assert.equal(status, 'live');
  const e = merge.mergeEntitlements([{ status: 'active', price_id: 'restpilot_annual', current_period_end: iso(Date.now() + DAY), cancel_at_period_end: false, environment: 'live' }], [],
    { stripeEnvironment: status, appleEnvironments: ['live'] });
  assert.equal(decide('ios', e).purchase, null);
});

test('(c) duplicates: an Apple-active user on the website sees no Stripe checkout', async () => {
  const w = world();
  w.apple(ALICE, 'monthly');
  const d = decide('web', w.entitlement(ALICE));
  assert.equal(d.view, 'status'); assert.equal(d.purchase, null);
  assert.deepEqual(d.manage, [{ source: 'apple', path: 'app_store' }]);
});

test('(c) duplicates: server guard REFUSES website Stripe checkout for an Apple-active user (no Stripe call)', async () => {
  const w = world();
  w.apple(ALICE, 'annual');
  const h = checkoutHarness({ env: { NODE_ENV: 'production' }, storeRows: w.rowsFor(ALICE) });
  const res = await h.checkout('restpilot_monthly');
  assert.match(res.error, /already have RestPilot Premium through the App Store/);
  assert.deepEqual(h.stripeCalls, [], 'no Stripe request is made');
});

test('(c) duplicates: guard lets checkout proceed unchanged once the Apple subscription has expired', async () => {
  const h = checkoutHarness({ env: { NODE_ENV: 'production' },
    storeRows: [{ environment: 'live', plan: 'monthly', period_type: 'normal', expires_at: iso(Date.now() - DAY), grace_expires_at: null, will_renew: false }] });
  assert.equal((await h.checkout('restpilot_monthly')).clientSecret, 'cs_secret_test');
  assert.deepEqual(h.stripeCalls, ['prices.list', 'customers.search', 'customers.list', 'customers.create', 'checkout.sessions.create']);
});

test('(c) duplicates: a test purchase (TestFlight, App Review) is no reason to refuse a real one', async () => {
  const h = checkoutHarness({ env: { NODE_ENV: 'production' }, storeRows: [{ environment: 'sandbox', plan: 'monthly', period_type: 'normal', expires_at: iso(Date.now() + DAY), grace_expires_at: null, will_renew: true }] });
  assert.equal((await h.checkout('restpilot_monthly')).clientSecret, 'cs_secret_test');
});

test('(c) duplicates: guard fails closed when the App Store status cannot be read', async () => {
  const h = checkoutHarness({ env: { NODE_ENV: 'production' }, storeError: { message: 'db down' } });
  assert.match((await h.checkout('restpilot_annual')).error, /couldn't check your existing subscriptions/);
  assert.deepEqual(h.stripeCalls, []);
});

test('(c) duplicates: with App Store sales switched off the guard is never reached', async () => {
  const h = checkoutHarness({ env: { NODE_ENV: 'production', IAP_ENABLED: 'false' }, storeRows: [{ environment: 'live', plan: 'monthly', period_type: 'normal', expires_at: iso(Date.now() + DAY), grace_expires_at: null, will_renew: true }] });
  assert.equal((await h.checkout('restpilot_monthly')).clientSecret, 'cs_secret_test');
  assert.equal(h.storeReads, 0, 'store_entitlements not read');
});

test('(c) duplicates: both channels renewing is flagged for support with both manage paths', async () => {
  const w = world();
  w.stripeRows.set(ALICE, [{ status: 'active', price_id: 'restpilot_monthly', current_period_end: iso(w.now + 9 * DAY), cancel_at_period_end: false, environment: 'live' }]);
  w.apple(ALICE, 'annual');
  const e = w.entitlement(ALICE);
  assert.equal(e.duplicateBilling, true);
  for (const surface of ['ios', 'web']) {
    const d = decide(surface, e);
    assert.equal(d.duplicateBillingWarning, true); assert.equal(d.purchase, null);
    assert.deepEqual(d.manage.map((m) => m.source).sort(), ['apple', 'stripe']);
  }
  // Once one is canceled, the warning clears.
  w.stripeRows.set(ALICE, [{ status: 'active', price_id: 'restpilot_monthly', current_period_end: iso(w.now + 9 * DAY), cancel_at_period_end: true, environment: 'live' }]);
  assert.equal(w.entitlement(ALICE).duplicateBilling, false);
});

// ---- website checkout harness (real handler, Stripe/Supabase replaced) -------
function checkoutHarness({ env, storeRows = [], storeError = null, webCheckout = true }) {
  const source = stripTypeScriptTypes(readFileSync(new URL('../src/lib/billing.functions.ts', import.meta.url), 'utf8'))
    .replace(/^import[\s\S]*?;\n/gm, '').replaceAll('export const ', 'const ');
  const stripeCalls = [];
  let storeReads = 0;
  const stripe = {
    customers: { async search() { stripeCalls.push('customers.search'); return { data: [] }; }, async list() { stripeCalls.push('customers.list'); return { data: [] }; }, async create() { stripeCalls.push('customers.create'); return { id: 'cus_new' }; } },
    prices: { async list({ lookup_keys }) { stripeCalls.push('prices.list'); const k = lookup_keys[0];
      return { data: [{ id: `price_${k}`, lookup_key: k, active: true, type: 'recurring', product: 'prod', recurring: { interval: k === 'restpilot_monthly' ? 'month' : 'year', interval_count: 1 } }] }; } },
    checkout: { sessions: { async create() { stripeCalls.push('checkout.sessions.create'); return { client_secret: 'cs_secret_test' }; } } },
  };
  const supabase = {
    auth: { async getUser() { return { data: { user: { email: 'member@example.test' } } }; } },
  };
  const supabaseAdmin = {
    from(t) {
      assert.equal(t, 'store_entitlements'); storeReads++;
      const q = { select() { return q; }, eq(k, id) { assert.equal(k, 'user_id'); assert.equal(id, ALICE); return q; }, then(res, rej) { return Promise.resolve({ data: storeError ? null : storeRows, error: storeError }).then(res, rej); } };
      return q;
    },
  };
  const guard = loadTs('src/lib/entitlements/checkout-guard.ts', { modules: { '@/integrations/supabase/client.server': { supabaseAdmin }, './merge': merge, './store-errors': sync, './store-switch': storeSwitch }, globals: { console: { warn() {} } } });
  function createServerFn() { let v; const b = { middleware() { return b; }, inputValidator(fn) { v = fn; return b; }, handler(fn) { return (a) => fn({ ...a, data: v(a.data) }); } }; return b; }
  const ctx = vm.createContext({ URL, process: { env }, createServerFn, requireSupabaseAuth: {}, createStripeClient: () => stripe,
    ...loadReturnUrlGuard(), getStripeErrorMessage: (e) => e.message, appleSubscriptionBlocksCheckout: guard.appleSubscriptionBlocksCheckout, appSellsPremium: storeSwitch.appSellsPremium,
    // A website request with website checkout switched on (the guard only matters then).
    getRequest: () => new Request('https://restpilotai.com/', { headers: { 'user-agent': 'Mozilla/5.0 (Macintosh)' } }),
    isNativeAppRequest: () => false, NATIVE_PURCHASE_UNAVAILABLE: 'native', webCheckoutEnabled: () => webCheckout, WEB_CHECKOUT_DISABLED_MESSAGE: 'web checkout off' });
  const { createCheckoutSession } = vm.runInContext(`${source}\n({createCheckoutSession})`, ctx);
  return {
    stripeCalls, get storeReads() { return storeReads; },
    checkout: (priceId) => createCheckoutSession({ context: { supabase, userId: ALICE },
      data: { priceId, environment: 'live', returnUrl: 'https://restpilotai.com/profile?session_id={CHECKOUT_SESSION_ID}' } }),
  };
}

// ============================ existing lifetime purchasers ===================
test('lifetime: an existing lifetime purchaser is active premium everywhere, with no buy button and nothing to cancel', async () => {
  const w = world();
  const life = { status: 'lifetime', price_id: 'restpilot_lifetime', current_period_end: null, cancel_at_period_end: false, environment: 'live' };
  w.stripeRows.set(ALICE, [life]);
  const e = w.entitlement(ALICE);
  assert.equal(e.active, true); assert.equal(e.state, 'lifetime'); assert.equal(e.plan, 'lifetime'); assert.equal(e.expiresAt, null);
  assert.equal(e.willRenew, false); assert.equal(e.duplicateBilling, false);
  assert.equal(w.entitlement(ALICE, Date.now() + 50 * 365 * DAY).active, true, 'never expires');
  for (const surface of ['ios', 'web', 'other_native']) {
    const d = decide(surface, e);
    assert.equal(d.view, 'status', surface); assert.equal(d.purchase, null, surface); assert.equal(d.externalPurchaseLink, false, surface);
  }
});

test('lifetime: lifetime alongside a renewing App Store subscription keeps lifetime and does not count as double billing', async () => {
  const w = world();
  w.stripeRows.set(ALICE, [{ status: 'lifetime', price_id: 'restpilot_lifetime', current_period_end: null, cancel_at_period_end: false, environment: 'live' }]);
  w.apple(ALICE, 'monthly');
  const e = w.entitlement(ALICE);
  assert.equal(e.state, 'lifetime');
  assert.equal(e.duplicateBilling, false, 'only one channel renews');
  assert.deepEqual(decide('ios', e).manage.map((m) => m.source).sort(), ['apple', 'stripe'], 'the Apple subscription can still be cancelled');
});

// The voice gate on main is covered in tests/apple-iap-main.test.mjs.
