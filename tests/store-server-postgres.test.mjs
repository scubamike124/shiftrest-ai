import assert from "node:assert/strict";
import { test, after } from "node:test";
import { readFileSync } from "node:fs";
import { startMigratedDatabase } from "./_pg-supabase.mjs";

const db = startMigratedDatabase();
after(() => db.stop?.());
test(
  "server-only reconciliation after retirement preserves budget, expiry, grace and event replay protection",
  { skip: db.skip || false },
  () => {
    const uid = "99999999-2222-4000-8000-000000000000";
    for (const name of [
      "0002_store_entitlements",
      "0003_retire_store_entitlements",
      "0006_ai_reservations",
      "0007_store_server_sync",
    ]) {
      db.sql(
        readFileSync(new URL("../drizzle/migrations/" + name + ".sql", import.meta.url), "utf8"),
      );
    }
    db.sql(`INSERT INTO auth.users (id,email) VALUES ('${uid}','store@example.invalid')`);
    const snapshot = (
      expires,
      grace,
      now = "now()",
    ) => `SELECT public.apply_store_entitlement(jsonb_build_object(
   'user_id','${uid}','environment','live','store','app_store','product_id','test-monthly','snapshot_at',${now},'expires_at',${expires},'grace_expires_at',${grace})) AS ok`;
    const active = "now()+interval '1 day'",
      expired = "now()-interval '1 day'";
    const insert =
      "INSERT INTO public.store_webhook_events(event_id) VALUES('duplicate') ON CONFLICT DO NOTHING";
    for (const role of ["anon", "authenticated"]) {
      for (const stmt of [
        "SELECT * FROM public.store_entitlements",
        "SELECT * FROM public.store_webhook_events",
        insert,
        snapshot(active, "null"),
      ]) {
        assert.throws(() => db.sql(`SET ROLE ${role}; ${stmt};`), /permission denied/);
      }
    }
    assert.throws(
      () => db.sql("SET ROLE service_role; DELETE FROM public.store_entitlements;"),
      /permission denied/,
    );
    assert.throws(
      () => db.sql("SET ROLE service_role; UPDATE public.store_entitlements SET plan='annual';"),
      /permission denied/,
    );
    const remaining = () => db.json(`SELECT public.ai_remaining('${uid}') as n`)[0].n;
    const apply = (...args) => db.json(snapshot(...args), { role: "service_role" })[0].ok;
    db.json(snapshot(active, "null").replace("'live'", "'sandbox'"), { role: "service_role" });
    assert.equal(remaining(), 15000, "sandbox receipt cannot elevate the production allowance");
    db.sql("DELETE FROM public.store_entitlements WHERE environment='sandbox'");
    assert.equal(remaining(), 15000);
    assert.equal(apply(active, "null"), true);
    assert.equal(remaining(), 500000);
    assert.equal(apply(expired, "null", expired), false);
    assert.equal(remaining(), 500000);
    assert.equal(apply(expired, "null"), true);
    assert.equal(remaining(), 15000);
    assert.equal(apply(expired, active), true);
    assert.equal(remaining(), 500000);
    assert.equal(
      db.json("SELECT * FROM public.store_entitlements", { role: "service_role" }).length,
      1,
    );
    db.sql(`SET ROLE service_role; ${insert}; ${insert};`);
    assert.equal(
      db.json("SELECT * FROM public.store_webhook_events", { role: "service_role" }).length,
      1,
    );
  },
);
