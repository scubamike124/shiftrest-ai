// docs/storekit/2026-12-25-reviewer-account.sql on a real PostgreSQL.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { readFileSync } from "node:fs";
import { quoteLiteral as q, startMigratedDatabase } from "./_pg-supabase.mjs";

const file = (path) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
const db = startMigratedDatabase();
after(() => db.stop?.());
const MAIN = "app-review@amberoneai.com";
const AFTER = "app-review-after@amberoneai.com";
const person = (n, email) => {
  const id = `20000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
  db.sql(
    `insert into auth.users (id, email, email_confirmed_at) values ('${id}', ${q(email)}, now());`,
  );
  return id;
};
const server = (expression) => db.json(`select ${expression} as v`, { role: "service_role" })[0].v;
const reset = (email) => server(`public.reviewer_account_reset(${q(email)})`);
const access = (id) => server(`public.app_access('${id}')`);
const units = (id) => db.json(`select public.ai_remaining('${id}') as v`)[0].v;
const count = (table, id) =>
  db.json(`select count(*)::int as n from public.${table} where user_id = '${id}'`)[0].n;

describe("reviewer_account_reset", { skip: db.skip || false }, () => {
  let main, later, customer;
  before(() => {
    db.sql(`alter table auth.users add column if not exists email_confirmed_at timestamptz;
      create table if not exists auth.identities (id uuid primary key default gen_random_uuid(), user_id uuid references auth.users (id) on delete cascade,
        provider text, provider_id text, identity_data jsonb default '{}');`);
    for (const name of [
      "0002_store_entitlements",
      "0003_retire_store_entitlements",
      "0006_ai_reservations",
      "0007_store_server_sync",
    ])
      db.sql(file(`drizzle/migrations/${name}.sql`));
    db.sql(file("docs/storekit/2026-12-25-premium.sql"));
    for (let i = 0; i < 2; i++) db.sql(file("docs/storekit/2026-12-25-reviewer-account.sql"));
    customer = person(3, "someone@example.test");
    db.sql(
      `insert into public.shifts (user_id, day, start_min, end_min) values ('${customer}', 1, 60, 120);`,
    );
    server(`public.open_free_access('${customer}', null)`);
  });

  test("no account yet: says so and makes nothing", () => {
    assert.equal(reset(MAIN), null);
    main = person(1, MAIN);
    later = person(2, AFTER);
  });

  test("refuses every other address, and every caller but the server", () => {
    for (const email of [
      "someone@example.test",
      "APP-REVIEW@amberoneai.com",
      "app-review+1@amberoneai.com",
      "",
    ])
      assert.throws(() => reset(email), /not a review account/, email);
    for (const role of ["anon", "authenticated"])
      assert.throws(
        () => db.json(`select public.reviewer_account_reset(${q(MAIN)}) as v`, { role }),
        /permission denied/,
      );
  });

  test("the two accounts: hours not started, and hours over; samples in both, Premium in neither", () => {
    assert.equal(reset(MAIN), main);
    assert.equal(reset(AFTER), later);
    assert.equal(access(main).reason, "not_started");
    assert.equal(access(later).reason, "ended");
    assert.equal(units(later), 0);
    for (const id of [main, later]) {
      assert.equal(count("shifts", id), 5);
      assert.equal(count("wearable_readings", id), 14);
      assert.equal(count("user_roles", id), 0);
      assert.equal(count("subscriptions", id) + count("store_entitlements", id), 0);
      assert.equal(count("legal_acceptances", id), 0, "no agreement is made up for the reviewer");
    }
  });

  test("a used review account starts again: hours, allowance, purchase, role and changes are gone", () => {
    assert.equal(server(`public.open_free_access('${main}', null)`).state, "free");
    assert.ok(units(main) > 0);
    const now = (h) => new Date(Date.now() + h * 3_600_000).toISOString();
    const bought = {
      environment: "sandbox",
      original_transaction_id: "77",
      transaction_id: "1",
      account_token: main,
      product_id: "restpilot_monthly",
      purchased_at: now(-1),
      expires_at: now(1),
      revoked_at: null,
      signed_at: now(-1),
    };
    server(`public.apple_record(${q(JSON.stringify(bought))}::jsonb, null, '${main}')`);
    db.sql(
      `insert into public.user_roles (user_id, role) values ('${main}', 'admin'); delete from public.shifts where user_id = '${main}';`,
    );
    assert.equal(access(main).state, "premium");
    assert.equal(reset(MAIN), main);
    assert.equal(access(main).reason, "not_started");
    assert.equal(count("apple_subscriptions", main) + count("user_roles", main), 0);
    assert.equal(count("shifts", main), 5);
    assert.equal(
      server(`public.open_free_access('${main}', null)`).state,
      "free",
      "the hours can be started again",
    );
  });

  test("a review account that was deleted and made again gets its hours too", () => {
    server(`public.free_access_remember('${main}')`);
    db.sql(`delete from auth.users where id = '${main}'`);
    main = person(4, MAIN);
    assert.equal(reset(MAIN), main);
    assert.equal(server(`public.open_free_access('${main}', null)`).state, "free");
  });

  test("nobody else is touched", () => {
    assert.equal(count("shifts", customer), 1);
    assert.equal(access(customer).state, "free");
    assert.ok(db.json("select count(*)::int as n from public.free_access_claims")[0].n >= 1);
  });
});
