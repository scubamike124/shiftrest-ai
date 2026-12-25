// docs/storekit/2026-12-25-premium.sql on a real PostgreSQL: Apple subscriptions and the 24 hours of free access.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { readFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { quoteLiteral as q, startMigratedDatabase } from "./_pg-supabase.mjs";

const file = (path) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
const APPLY = file("docs/storekit/2026-12-25-premium.sql");
const UNDO = file("docs/storekit/2026-12-25-premium-rollback.sql");
const db = startMigratedDatabase();
after(() => db.stop?.());

let serial = 0;
function account({ email, confirmed = true, provider } = {}) {
  const id = `10000000-0000-4000-8000-${String(++serial).padStart(12, "0")}`;
  db.sql(`insert into auth.users (id, email, email_confirmed_at)
    values ('${id}', ${q(email ?? `person${serial}@example.test`)}, ${confirmed ? "now()" : "null"});`);
  if (provider) db.sql(`insert into auth.identities (user_id, provider, provider_id) values ('${id}', 'google', ${q(provider)});`);
  return id;
}
const server = (expression) => db.json(`select ${expression} as v`, { role: "service_role" })[0].v;
const access = (id) => server(`public.app_access('${id}')`);
const open = (id, network = "203.0.113.7") => server(`public.open_free_access('${id}', ${network === null ? "null" : q(network)})`);
const units = (id) => db.json(`select public.ai_remaining('${id}') as v`)[0].v;
const has = (id, env) => server(`public.has_active_subscription('${id}', '${env}')`);
const iso = (hours) => new Date(Date.now() + hours * 3_600_000).toISOString();
let chain = 1000;
const bought = (over = {}) => ({
  environment: "live", original_transaction_id: String(++chain), transaction_id: "1", account_token: null,
  product_id: "restpilot_monthly", purchased_at: iso(-1), expires_at: iso(700), revoked_at: null, signed_at: iso(-1), ...over,
});
const record = (t, claimant = null, renewal = null) =>
  server(`public.apple_record(${q(JSON.stringify(t))}::jsonb, ${renewal ? `${q(JSON.stringify(renewal))}::jsonb` : "null"}, ${claimant ? `'${claimant}'` : "null"})`);
/** Moves a window back in time: only a superuser with the trigger off can, which is the point of the trigger. */
const age = (id, hours) => db.sql(`alter table public.free_access_windows disable trigger free_access_write_once;
  update public.free_access_windows set started_at = started_at - interval '${hours} hours', ends_at = ends_at - interval '${hours} hours' where user_id = '${id}';
  alter table public.free_access_windows enable trigger free_access_write_once;`);

describe("docs/storekit/2026-12-25-premium.sql", { skip: db.skip || false }, () => {
  before(() => {
    db.sql(`alter table auth.users add column if not exists email_confirmed_at timestamptz;
      create table if not exists auth.identities (id uuid primary key default gen_random_uuid(), user_id uuid references auth.users (id) on delete cascade,
        provider text, provider_id text, identity_data jsonb default '{}');`);
    for (const name of ["0002_store_entitlements", "0003_retire_store_entitlements", "0006_ai_reservations", "0007_store_server_sync"])
      db.sql(file(`drizzle/migrations/${name}.sql`));
  });

  test("applying it, also twice, changes no allowance until the first window opens", () => {
    const old = account();
    const before = units(old);
    assert.equal(before, 15000);
    db.sql(APPLY);
    const salt = db.json("select md5(salt) as v from public.free_access_secret")[0].v;
    db.sql(APPLY);
    assert.equal(db.json("select md5(salt) as v from public.free_access_secret")[0].v, salt, "same salt");
    assert.equal(units(old), before);
    assert.equal(access(old).reason, "not_started", "reading opens nothing");
    assert.equal(db.json("select count(*)::int as n from public.free_access_windows")[0].n, 0);
  });

  test("one window of exactly 24 hours, judged by the database, then nothing", () => {
    const a = account();
    const first = open(a);
    assert.equal(first.state, "free");
    assert.equal(Date.parse(first.ends_at) - Date.parse(first.started_at), 86_400_000);
    assert.equal(units(a), 30000);
    assert.deepEqual([open(a).started_at, access(a).started_at], [first.started_at, first.started_at], "never restarted");
    db.sql(`insert into public.ai_log (user_id, intent, model, prompt_tokens, completion_tokens, status) values ('${a}', 'coach', 'm', 1000, 500, 'ok');`);
    assert.equal(units(a), 28500);
    age(a, 23);
    assert.equal(access(a).state, "free");
    age(a, 1);
    assert.deepEqual([access(a).state, access(a).reason, units(a)], ["none", "ended", 0]);
    assert.equal(open(a).state, "none");
    assert.equal(server(`public.has_ai_budget('${a}')`), false);
    assert.throws(() => db.sql(`update public.free_access_windows set ends_at = now() + interval '1 day' where user_id = '${a}'`), /decided once/);
  });

  test("the new rule holds for existing accounts too: nothing before they start, usage of before does not count", () => {
    const a = account();
    db.sql(`insert into public.ai_log (user_id, intent, model, prompt_tokens, completion_tokens, status, created_at)
      values ('${a}', 'coach', 'm', 9000, 0, 'ok', now() - interval '2 hours');`);
    assert.equal(units(a), 0);
    open(a);
    assert.equal(units(a), 30000);
  });

  test("ten starts at the same moment make one window", async () => {
    const a = account();
    const answers = await Promise.all(Array.from({ length: 10 }, () => new Promise((done, fail) => {
      const p = spawn("psql", ["-XqAt", "-d", db.url, "-c", `select public.open_free_access('${a}', '203.0.113.8')->>'started_at'`]);
      let out = "";
      p.stdout.on("data", (d) => (out += d));
      p.on("close", (code) => (code ? fail(new Error(`psql ${code}`)) : done(out.trim())));
    })));
    assert.equal(new Set(answers).size, 1);
    assert.ok(answers[0]);
  });

  test("deleting and registering again gives no second window, by address, alias or Google identity", () => {
    const a = account({ email: "Night.Nurse+one@gmail.com", provider: "g-1" });
    assert.equal(open(a).state, "free");
    db.sql(`update auth.users set email = 'changed@example.test' where id = '${a}';`);
    server(`public.free_access_remember('${a}')`);
    db.sql(`delete from auth.users where id = '${a}';`);
    assert.equal(db.json(`select count(*)::int as n from public.free_access_windows where user_id = '${a}'`)[0].n, 0);
    for (const who of [{ email: "nightnurse@googlemail.com" }, { email: "CHANGED@example.test" }, { email: "x@privaterelay.example", provider: "g-1" }]) {
      const again = open(account(who));
      assert.deepEqual([again.state, again.reason], ["none", "used_before"], who.email);
    }
    const kept = db.json("select claim_hash from public.free_access_claims").map((r) => r.claim_hash);
    assert.ok(kept.every((h) => /^[0-9a-f]{64}$/.test(h)), "hashes only");
    const never = account({ email: "never@example.test" });
    server(`public.free_access_remember('${never}')`);
    db.sql(`delete from auth.users where id = '${never}';`);
    assert.equal(open(account({ email: "never@example.test" })).state, "free", "someone who had none is not remembered");
  });

  test("an unconfirmed address opens nothing and loses nothing", () => {
    const a = account({ confirmed: false });
    assert.equal(open(a).reason, "unconfirmed");
    db.sql(`update auth.users set email_confirmed_at = now() where id = '${a}';`);
    assert.equal(open(a).state, "free");
  });

  test("daily ceilings per network (one IPv6 /64 is one network) and for everyone pause new windows, and decide nothing", () => {
    db.sql("update public.free_access_settings set openings_per_network = 1;");
    assert.equal(open(account(), "2001:db8:1:2::1").state, "free");
    const late = account();
    assert.equal(open(late, "2001:db8:1:2:ffff::9").reason, "paused");
    assert.equal(access(late).reason, "not_started");
    assert.equal(open(late, "2001:db8:1:3::1").state, "free");
    db.sql("update public.free_access_settings set openings_per_day = 0;");
    assert.equal(open(account(), null).reason, "paused");
    db.sql("update public.free_access_settings set openings_per_network = 25, openings_per_day = 100;");
    assert.equal(db.json("select count(*)::int as n from public.free_access_openings where network like '%:%' or network like '%.%'")[0].n, 0, "no address is stored");
  });

  test("the owner hears of 80% and of 100% of a day's windows, once each", () => {
    db.sql(`delete from public.free_access_openings; update public.free_access_settings set openings_per_day = 5;`);
    const alerts = Array.from({ length: 7 }, () => open(account()).alert);
    assert.deepEqual(alerts, [null, null, null, 80, 100, null, null]);
    assert.equal(open(account()).reason, "paused");
    db.sql("update public.free_access_settings set openings_per_day = 100; delete from public.free_access_openings;");
  });

  test("an allowance the owner raised by hand stays a daily one; the old default of 60,000 is not one", () => {
    const cap = (n) => {
      const id = account();
      db.sql(`insert into public.user_prefs (user_id, ai_daily_token_cap) values ('${id}', ${n})
        on conflict (user_id) do update set ai_daily_token_cap = excluded.ai_daily_token_cap;`);
      return id;
    };
    const raised = cap(200000);
    assert.deepEqual([access(raised).state, access(raised).reason, units(raised), open(raised).state], ["premium", "personal", 200000, "premium"]);
    record(bought({ account_token: raised }), raised);
    assert.equal(units(raised), 500000, "a subscription counts first");
    for (const n of [60000, 15000]) assert.deepEqual([access(cap(n)).reason, units(cap(n))], ["not_started", 0], String(n));
    const mine = cap(15000);
    db.sql(`set role authenticated; select set_config('request.jwt.claim.sub', '${mine}', false); update public.user_prefs set ai_daily_token_cap = 200000 where user_id = '${mine}';`);
    assert.equal(access(mine).reason, "not_started", "a customer cannot raise it");
  });

  test("a busy sign-in table stops the three files within seconds instead of holding up customers", async () => {
    const files = [APPLY, UNDO, file("docs/storekit/2026-12-25-reviewer-account.sql")];
    for (const text of files) assert.match(text, /\nbegin;\n(--[^\n]*\n)?set local lock_timeout = '5s';\n/);
    const busy = spawn("psql", ["-Xq", "-d", db.url, "-c", "begin; lock table public.store_entitlements in row exclusive mode; select pg_sleep(9); rollback;"]);
    const over = new Promise((done) => busy.on("close", done));
    await new Promise((r) => setTimeout(r, 700));
    assert.throws(() => db.sql(APPLY), /lock timeout/);
    await over;
    db.sql(APPLY);
  });

  test("testers and website subscribers are premium and use up no window", () => {
    const tester = account();
    db.sql(`insert into public.user_roles (user_id, role) values ('${tester}', 'tester');`);
    const web = account();
    db.sql(`insert into public.subscriptions (user_id, stripe_subscription_id, stripe_customer_id, product_id, price_id, status, environment, current_period_end)
      values ('${web}', 'sub_${web}', 'cus_1', 'p', 'restpilot_monthly', 'trialing', 'live', now() + interval '5 days');`);
    for (const id of [tester, web]) assert.equal(open(id).state, "premium");
    assert.equal(units(web), 500000, "a running Stripe trial keeps its terms");
    db.sql(`update public.subscriptions set current_period_end = now() - interval '1 minute' where user_id = '${web}';`);
    assert.equal(access(web).reason, "not_started");
  });

  test("a purchase opens Premium; expiry, grace, refund and a reversed refund follow Apple", () => {
    const a = account();
    const t = bought({ account_token: a });
    assert.equal(record(t, a), "mine");
    assert.deepEqual([has(a, "live"), has(a, "sandbox"), units(a), access(a).state], [true, false, 500000, "premium"]);
    const refund = { ...t, revoked_at: iso(0), signed_at: iso(-0.5) };
    record(refund);
    assert.equal(has(a, "live"), false);
    record(t, a);
    assert.equal(has(a, "live"), false, "the older text does not undo the refund");
    record({ ...t, signed_at: iso(-0.4) });
    assert.equal(has(a, "live"), true, "refund reversed");
    record({ ...t, transaction_id: "2", purchased_at: iso(0), expires_at: iso(1400), signed_at: iso(0) });
    record(refund);
    assert.equal(has(a, "live"), true, "a refund of an old period leaves the new one");

    const b = account();
    const old = bought({ account_token: b, purchased_at: iso(-800), expires_at: iso(-1), signed_at: iso(-800) });
    record(old, b);
    assert.equal(has(b, "live"), false);
    const renewal = { environment: "live", original_transaction_id: old.original_transaction_id, auto_renew: true, grace_until: iso(100), billing_retry: true, signed_at: iso(-1) };
    record(old, b, renewal);
    assert.equal(has(b, "live"), true, "grace");
    record(old, b, { ...renewal, grace_until: null, signed_at: iso(-2) });
    assert.equal(has(b, "live"), true, "older renewal information is ignored");
    record(old, b, { ...renewal, grace_until: null, signed_at: iso(0) });
    assert.equal(has(b, "live"), false);
  });

  test("one Apple subscription never opens two accounts; it survives its account", () => {
    const [a, b] = [account(), account()];
    const t = bought({ account_token: a });
    assert.equal(record(t, a), "mine");
    assert.equal(record(t, b), "other");
    assert.deepEqual([has(a, "live"), has(b, "live")], [true, false]);
    const nameless = bought();
    assert.equal(record(nameless), "none", "a notification alone gives it to nobody");
    assert.equal(record(nameless, b), "mine");
    assert.equal(record(nameless, a), "other");
    db.sql(`delete from auth.users where id = '${a}';`);
    assert.equal(db.json(`select count(*)::int as n from public.apple_subscriptions s where to_jsonb(s)::text like '%${a}%'`)[0].n, 0, "nothing in the record names the deleted account");
    const c = account();
    assert.equal(record(t, c), "mine", "the buyer's new account can restore it");
    // Bought again (lapsed in between) while signed in to another account: Apple's newest word decides, and it moves.
    assert.equal(record({ ...t, account_token: b, transaction_id: "9", purchased_at: iso(0), expires_at: iso(900), signed_at: iso(0) }, b), "mine");
    assert.equal(has(c, "live"), false);
  });

  test("a sandbox purchase counts as sandbox, a week at most, and never touches a live record", () => {
    const a = account();
    const long = bought({ environment: "sandbox", account_token: a, purchased_at: iso(-24 * 6), expires_at: iso(9000) });
    record(long, a);
    assert.deepEqual([has(a, "live"), has(a, "sandbox")], [false, true]);
    const b = account();
    record(bought({ environment: "sandbox", account_token: b, purchased_at: iso(-24 * 8), expires_at: iso(9000) }), b);
    assert.equal(has(b, "sandbox"), false);
    const paid = bought({ account_token: b });
    record(paid, b);
    record({ ...paid, environment: "sandbox", revoked_at: iso(0) }, b);
    assert.equal(has(b, "live"), true);
  });

  test("what a customer made during the 24 hours is untouched by the end, by not buying and by buying", () => {
    const a = account();
    open(a);
    db.sql(`insert into public.coach_messages (user_id, role, content) values ('${a}', 'user', 'kept');
      insert into public.user_events (user_id, kind, title, starts_at) values ('${a}', 'personal', 'kept', now());`);
    const rows = () => db.json(`select (select count(*) from public.coach_messages where user_id = '${a}')::int as m,
      (select count(*) from public.user_events where user_id = '${a}')::int as e`)[0];
    const made = rows();
    assert.ok(made.m > 0 && made.e > 0);
    age(a, 25);
    assert.equal(access(a).state, "none");
    assert.deepEqual(rows(), made);
    record(bought({ account_token: a }), a);
    assert.equal(access(a).state, "premium");
    assert.deepEqual(rows(), made);
  });

  test("browsers reach nothing, and the server can only read and call", () => {
    const a = account();
    for (const role of ["anon", "authenticated"])
      for (const statement of ["select * from public.apple_subscriptions", "select * from public.free_access_windows",
        "select * from public.free_access_settings", "select * from public.free_access_claims", "select * from public.free_access_secret",
        "select * from public.free_access_openings", `select public.app_access('${a}')`, `select public.open_free_access('${a}')`,
        `select public.free_access_remember('${a}')`, `select public.ai_remaining('${a}')`, "select public.apple_record('{}')"])
        assert.throws(() => db.sql(`set role ${role}; ${statement};`), /permission denied/, `${role}: ${statement}`);
    for (const statement of ["select * from public.free_access_secret", "select * from public.free_access_claims", `delete from public.free_access_windows`,
      `insert into public.free_access_windows (user_id) values ('${a}')`, "update public.apple_subscriptions set expires_at = now()",
      `select * from public.free_access_hashes('${a}')`, `select public.apple_refresh_entitlement('${a}', 'live')`,
      "select public.apply_store_entitlement('{}'::jsonb)", "update public.free_access_settings set ai_units = 1"])
      assert.throws(() => db.sql(`set role service_role; ${statement};`), /permission denied/, statement);
    assert.throws(() => server("public.apple_record('{}'::jsonb)"), /invalid apple transaction/);
  });

  test("the rollback restores the old rules, and applying again continues where it stopped", () => {
    const had = account({ email: "had@example.test" });
    open(had);
    const paying = account();
    const t = bought({ account_token: paying });
    record(t, paying);
    db.sql(UNDO);
    db.sql(UNDO);
    assert.deepEqual([units(had), units(paying), has(paying, "live")], [15000, 500000, true]);
    assert.throws(() => server(`public.app_access('${had}')`), /does not exist/);
    db.sql(APPLY);
    assert.equal(access(had).state, "free");
    assert.equal(record(t, account()), "other");
    assert.equal(open(account({ email: "had@example.test" })).reason, "used_before");
  });
});
