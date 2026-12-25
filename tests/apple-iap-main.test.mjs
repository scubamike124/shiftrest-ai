// App Store subscriptions beside the website's Stripe ones: status, double billing, Profile and the voice gate,
// also while the database change of docs/storekit is not applied. No network.
// Apple's signatures and the SQL: app-store-server, premium-sql. The app's side: app-store-client.
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import test from 'node:test';
import { loadTs } from './_load-ts.mjs';
import { loadNativeApp, APP_UA, SAFARI_UA } from './_native-harness.mjs';

const read = (p) => readFileSync(new URL('../' + p, import.meta.url), 'utf8');
const storeSwitch = loadTs('src/lib/entitlements/store-switch.ts');
const merge = loadTs('src/lib/entitlements/merge.ts', { modules: { './store-switch': storeSwitch } });
const sync = loadTs('src/lib/entitlements/store-errors.ts');
const quiet = { warn() {}, error() {}, log() {} };

const USER = '11111111-1111-4111-8111-111111111111';
const DAY = 86_400_000;
const iso = (ms) => new Date(ms).toISOString();
const MISSING = { code: 'PGRST205', message: "Could not find the table 'public.store_entitlements' in the schema cache" };
const ENV_ON = { IAP_ENABLED: 'true' };

// ---- the migration is pending, not applied ---------------------------------
test('migration: store_entitlements is shipped as a PENDING file, never in supabase/migrations', () => {
  const applied = readdirSync(new URL('../supabase/migrations/', import.meta.url));
  for (const f of applied) assert.doesNotMatch(read(`supabase/migrations/${f}`), /store_entitlements|apply_store_entitlement/, f);
  const pending = read('supabase/pending-migrations/20261115120000_store_entitlements.sql');
  assert.match(pending, /PENDING: NOT APPLIED/);
  // has_active_subscription keeps the Stripe conditions verbatim (only adds an OR).
  const stripeBody = `(status IN ('active', 'trialing') AND (current_period_end IS NULL OR current_period_end > now()))
      OR (status = 'canceled' AND current_period_end IS NOT NULL AND current_period_end > now())
      OR (status = 'lifetime')`;
  assert.ok(pending.includes(stripeBody));
  assert.ok(read('supabase/migrations/20260626222351_6ee9b465-a4e1-4d6d-8755-4fb200212e6c.sql').includes(stripeBody));
});

test('missing-table detection: PostgREST and Postgres codes and messages', () => {
  for (const e of [MISSING, { code: '42P01' }, { code: '42883' }, { code: 'PGRST202' }, { message: 'relation "public.store_entitlements" does not exist' }, { message: 'Could not find the function public.apply_store_entitlement(_snapshot) in the schema cache' }]) {
    assert.equal(sync.isMissingRelationError(e), true, JSON.stringify(e));
  }
  for (const e of [null, undefined, 'x', { code: '57014' }, { message: 'connection reset' }, { code: '23505', message: 'duplicate key' }]) {
    assert.equal(sync.isMissingRelationError(e), false, JSON.stringify(e));
  }
});

// ---- table absent: status, restore, checkout guard --------------------------
function serverFns({ env = {}, stripeRows = [], storeError = null, storeRows = [], recordPurchases = async () => { throw new Error('not expected'); } } = {}) {
  const warnings = [];
  const reads = [];
  const supabaseAdmin = {
    from(table) {
      return { select: () => ({ eq: async (key, id) => {
        reads.push([table, key, id]);
        return { data: storeError ? null : table === 'store_entitlements' ? storeRows : [], error: storeError };
      } }) };
    },
  };
  const fns = loadTs('src/lib/entitlements/entitlement.functions.ts', {
    modules: {
      '@tanstack/react-start': { createServerFn() { const b = { middleware: () => b, inputValidator: () => b, handler: (fn) => fn }; return b; } },
      '@/integrations/supabase/auth-middleware': { requireSupabaseAuth: {} },
      '@/lib/billing-flags': { paymentsClientToken: () => 'pk_live_x' },
      '@/integrations/supabase/client.server': { supabaseAdmin },
      './merge': merge,
      './store-errors': sync, './store-switch': storeSwitch,
      './app-store-products': loadTs('src/lib/entitlements/app-store-products.ts'),
      './apple-store.server': { recordPurchases },
      '@/lib/api/ratelimit.server': { enforceRateLimit: async () => null },
    },
    globals: { process: { env }, console: { warn: (m) => warnings.push(m), error() {} } },
  });
  const supabase = {
    from(table) {
      assert.equal(table, 'subscriptions');
      return { select: () => ({ eq: async (key, id) => {
        reads.push([table, key, id]);
        return { data: stripeRows, error: null };
      } }) };
    },
  };
  return { fns, warnings, reads, ctx: { context: { userId: USER, supabase } } };
}

test('status uses user-scoped Stripe and backend-only Apple reads, both bound to the verified identity', async () => {
  for (const enabled of [true, false]) {
    const { fns, reads, ctx } = serverFns({ env: enabled ? {} : { IAP_ENABLED: 'false' }, storeRows: [appleRow()] });
    const result = await fns.getEntitlementStatus({ ...ctx, data: { userId: 'another-account' } });
    assert.equal(result.entitlement.hasApple, enabled);
    const expected = [['subscriptions', 'user_id', USER]];
    if (enabled) expected.push(['store_entitlements', 'user_id', USER], ['apple_subscriptions', 'user_id', USER]);
    assert.deepEqual(reads, expected);
  }
});

const stripeActive = { status: 'active', price_id: 'restpilot_monthly', current_period_end: iso(Date.now() + 9 * DAY), cancel_at_period_end: false, environment: 'live' };

test('table absent: status still reports Stripe (and lifetime) access; Apple inert; iapReady false; logged once', async () => {
  for (const [rows, active] of [[[stripeActive], true], [[{ status: 'lifetime', price_id: 'restpilot_lifetime', current_period_end: null, cancel_at_period_end: false, environment: 'live' }], true], [[], false]]) {
    const { fns, warnings, ctx } = serverFns({ stripeRows: rows, storeError: MISSING });
    const res = await fns.getEntitlementStatus(ctx);
    assert.equal(res.entitlement.active, active);
    assert.equal(res.entitlement.hasApple, false);
    assert.equal(res.iapReady, false);
    await fns.getEntitlementStatus(ctx);
    assert.equal(warnings.length, 1, 'warned once per instance');
    assert.match(warnings[0], /docs\/storekit is not applied/);
  }
});

test('status fails closed (no buy button) on any other store read error', async () => {
  const { fns, ctx } = serverFns({ storeError: { code: '57014', message: 'timeout' } });
  assert.match((await fns.getEntitlementStatus(ctx)).error, /unavailable/);
});

test('purchases are offered only when the server can record them; nothing else has to be set up', async () => {
  for (const [env, storeError, ready] of [[{}, null, true], [{ IAP_ENABLED: 'false' }, null, false], [{}, MISSING, false]]) {
    const { fns, ctx } = serverFns({ env, storeError });
    assert.equal((await fns.getEntitlementStatus(ctx)).iapReady, ready, JSON.stringify({ env, storeError }));
  }
  const data = { held: ['a.b.c'], past: [], renewals: [] };
  const off = serverFns({ env: { IAP_ENABLED: 'false' } });
  assert.equal((await off.fns.syncMyStoreEntitlement({ ...off.ctx, data })).error, 'In-app purchases are not available yet.');
  const missing = serverFns({ recordPurchases: async () => { throw new sync.StoreNotReadyError(); } });
  assert.equal((await missing.fns.syncMyStoreEntitlement({ ...missing.ctx, data })).error, 'In-app purchases are not available yet.');
  const down = serverFns({ recordPurchases: async () => { throw new Error('db'); } });
  assert.match((await down.fns.syncMyStoreEntitlement({ ...down.ctx, data })).error, /Couldn't confirm your App Store purchase yet/);
});

test('table absent: website checkout guard is inert (nothing to collide with); other errors still refuse', async () => {
  const guard = (error) => loadTs('src/lib/entitlements/checkout-guard.ts', {
    modules: { './merge': merge, './store-errors': sync, './store-switch': storeSwitch,
      '@/integrations/supabase/client.server': { supabaseAdmin: {
        from: () => ({ select: () => ({ eq: async () => ({ data: null, error }) }) }),
      } },
    }, globals: { console: quiet },
  });
  assert.equal(await guard(MISSING).appleSubscriptionBlocksCheckout(USER, ENV_ON), null);
  const failed = guard({ code: '57014' });
  assert.equal(await failed.appleSubscriptionBlocksCheckout(USER, ENV_ON), failed.APPLE_STATUS_UNAVAILABLE_MESSAGE);
  assert.equal(await failed.appleSubscriptionBlocksCheckout(USER, { IAP_ENABLED: 'false' }), null, 'sales off: never reads');
});

// ---- duplicate prevention: past_due Stripe blocks an App Store purchase ------
test('duplicates: a past_due / unpaid Stripe subscriber is never offered an App Store purchase', () => {
  const policy = loadTs('src/lib/entitlements/paywall-policy.ts');
  for (const status of ['past_due', 'unpaid']) {
    const e = merge.mergeEntitlements([{ ...stripeActive, status }], [], { stripeEnvironment: 'live', appleEnvironments: ['live'] });
    assert.equal(e.active, false); assert.equal(e.stripeBillingIssue, true);
    const d = policy.decidePaywall({ surface: 'ios', iapAvailable: true, storefront: 'USA', usExternalLinkEnabled: false, webCheckoutEnabled: false, entitlement: e });
    assert.equal(d.view, 'billing_issue'); assert.equal(d.purchase, null);
    assert.deepEqual(d.manage, [{ source: 'stripe', path: 'stripe_text_only' }], 'text only in the app');
  }
  // Sandbox rows do not count against a live deployment.
  assert.equal(merge.mergeEntitlements([{ ...stripeActive, status: 'past_due', environment: 'sandbox' }], [], { stripeEnvironment: 'live', appleEnvironments: [] }).stripeBillingIssue, false);
});

// ---- Profile: Apple subscribers ----------------------------------------------
function subscriptionState({ stripeRow = null, status }) {
  let serverCalls = 0;
  const supabase = {
    auth: { async getSession() { return { data: { session: { user: { id: USER } } } }; } },
    from() { const q = { select() { return q; }, eq() { return q; }, order() { return q; }, async limit() { return { data: stripeRow ? [stripeRow] : [], error: null }; } }; return q; },
  };
  const mod = loadTs('src/lib/subscription.ts', { modules: {
    '@/integrations/supabase/client': { supabase },
    '@/lib/stripe': { getStripeEnvironment: () => 'live', isPaymentsConfigured: () => true },
    '@/lib/entitlements/entitlement.functions': { getEntitlementStatus: async () => { serverCalls++; return status; } },
  } });
  return mod.getSubscriptionState().then((s) => ({ s, serverCalls }));
}
const appleOnly = (o = {}) => ({ iapReady: true, appleManagementUrl: null, entitlement: merge.mergeEntitlements([], [{ environment: 'live', plan: 'annual', period_type: 'normal', expires_at: iso(Date.now() + 300 * DAY), grace_expires_at: null, will_renew: true, ...o }], { stripeEnvironment: 'live', appleEnvironments: ['live'] }) });

test('Profile: an App Store subscriber shows as Premium (source apple); trial and cancel states carried over', async () => {
  const { s } = await subscriptionState({ status: appleOnly() });
  assert.equal(s.isPremium, true); assert.equal(s.source, 'apple'); assert.equal(s.tier, 'annual'); assert.equal(s.cancelAtPeriodEnd, false);
  const trial = await subscriptionState({ status: appleOnly({ period_type: 'trial', will_renew: false }) });
  assert.equal(trial.s.status, 'trialing'); assert.equal(trial.s.cancelAtPeriodEnd, true);
  const expired = await subscriptionState({ status: appleOnly({ expires_at: iso(Date.now() - DAY) }) });
  assert.equal(expired.s.isPremium, false, 'expired App Store subscription: no Premium');
  const errored = await subscriptionState({ status: { error: 'x' } });
  assert.equal(errored.s.isPremium, false);
});

test('Profile: for Stripe Premium / past_due, the server is not asked', async () => {
  assert.equal((await subscriptionState({ status: appleOnly() })).serverCalls, 1, 'website and app alike');
  const stripe = await subscriptionState({ stripeRow: { price_id: 'restpilot_monthly', status: 'active', current_period_end: iso(Date.now() + DAY), cancel_at_period_end: false, stripe_customer_id: 'cus_1' }, status: appleOnly() });
  assert.equal(stripe.serverCalls, 0); assert.equal(stripe.s.source, 'stripe');
  const pastDue = await subscriptionState({ stripeRow: { price_id: 'restpilot_monthly', status: 'past_due', current_period_end: iso(Date.now() - DAY), cancel_at_period_end: false, stripe_customer_id: 'cus_1' }, status: appleOnly() });
  assert.equal(pastDue.serverCalls, 0); assert.equal(pastDue.s.billingIssue, true);
});

test('Profile: Apple subscribers get Apple\'s manage link, never the Stripe portal; deletion warns them to cancel with Apple', () => {
  const src = read('src/routes/profile.tsx');
  assert.match(src, /\{subState\.source === "apple" && \(\s*\/\/[^\n]*\n\s*<a\s+href=\{APPLE_SUBSCRIPTIONS_URL\}/);
  assert.match(src, /subState\.source !== "apple" && subState\.tier !== "lifetime" && !inNativeApp && \(\s*<button/);
  assert.match(src, /Subscribed through the App Store\? Deleting your account does not cancel it/);
});

// ---- voice trial metering ----------------------------------------------------
function voice({ env = {}, stripeRow = null, store = { data: [], error: null } } = {}) {
  let storeReads = 0;
  const supabaseAdmin = {
    from(t) {
      const q = { select() { return q; }, eq() { return q; }, order() { return q; }, limit() { return q; },
        async maybeSingle() { return { data: t === 'subscriptions' ? stripeRow : null, error: null }; },
        then(res, rej) { storeReads++; assert.equal(t, 'store_entitlements'); return Promise.resolve(store).then(res, rej); } };
      return q;
    },
  };
  const mod = loadTs('src/lib/realtime/trial-usage.functions.ts', {
    modules: {
      '@tanstack/react-start': { createServerFn() { const b = { middleware: () => b, inputValidator: () => b, handler: (fn) => fn }; return b; } },
      '@/integrations/supabase/auth-middleware': { requireSupabaseAuth: {} },
      '@/lib/trial-limits': { TRIAL_VOICE_SECONDS_CAP: 600 },
      '@/integrations/supabase/client.server': { supabaseAdmin },
      '@/lib/entitlements/merge': merge,
    },
    globals: { process: { env } },
  });
  return { state: () => mod.loadTrialUsageState(USER, 'live'), get storeReads() { return storeReads; } };
}
const appleRow = (o = {}) => ({ environment: 'live', plan: 'monthly', period_type: 'trial', expires_at: iso(Date.now() + 10 * DAY), grace_expires_at: null, will_renew: true, ...o });

test('voice: App Store free-trial users are metered like Stripe trial users once IAP is on', async () => {
  assert.equal((await voice({ env: ENV_ON, store: { data: [appleRow()], error: null } }).state()).isTrial, true);
  assert.equal((await voice({ env: ENV_ON, store: { data: [appleRow({ period_type: 'normal' })], error: null } }).state()).isTrial, false, 'paid Apple: passthrough');
});

test('voice: unchanged with IAP off, for lifetime / active Stripe, and when the table is missing', async () => {
  const off = voice({ store: { data: [appleRow()], error: null } });
  assert.equal((await off.state()).isTrial, false); assert.equal(off.storeReads, 0, 'IAP off: store never read');
  assert.equal((await voice({ env: ENV_ON, stripeRow: { status: 'trialing' } }).state()).isTrial, true, 'Stripe trial unchanged');
  for (const status of ['lifetime', 'active']) {
    const v = voice({ env: ENV_ON, stripeRow: { status }, store: { data: [appleRow()], error: null } });
    assert.equal((await v.state()).isTrial, false, status); assert.equal(v.storeReads, 0);
  }
  assert.equal((await voice({ env: ENV_ON, store: { data: null, error: MISSING } }).state()).isTrial, false, 'missing table: no Apple trial, no error');
});

test('isolated repair matches the reviewed Stripe and Apple check and changes nothing else', () => {
  const original = read('supabase/pending-migrations/20261115120000_store_entitlements.sql');
  const repair = read('supabase/pending-migrations/20261221230000_restore_apple_subscription_check.sql');
  assert.equal(repair.replace(/^--.*$/gm, '').trim(), original.slice(original.indexOf('CREATE OR REPLACE FUNCTION public.has_active_subscription')).trim());
});
