import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { Buffer } from "node:buffer";
import { randomUUID } from "node:crypto";
import { loadTs } from "./_load-ts.mjs";
import { startMigratedDatabase } from "./_pg-supabase.mjs";
import * as realApple from "@apple/app-store-server-library";
const rc = loadTs("src/lib/entitlements/revenuecat.ts");
const modules = { "./revenuecat": rc };
const apple = loadTs("src/lib/entitlements/apple-status.ts", { modules });
const sync = loadTs("src/lib/entitlements/store-sync.server.ts", { modules });
const user = randomUUID(),
  other = randomUUID(),
  event = randomUUID();
const env = {
  IAP_ENABLED: "true",
  IAP_PROVIDER: "storekit2",
  APPLE_STORE_ENVIRONMENT: "Production",
  APPLE_STORE_APP_ID: "6849996668",
  APPLE_STORE_GROUP_ID: "567",
  APPLE_STORE_ISSUER_ID: "fixture",
  APPLE_STORE_KEY_ID: "fixture",
  APPLE_STORE_PRIVATE_KEY: "fixture",
  APPLE_STORE_ROOTS_BASE64: "YQ==",
};
const now = Date.now();
const tx = {
  appAccountToken: user,
  environment: "Production",
  originalTransactionId: "789",
  bundleId: "com.restpilotai.app",
  productId: "restpilot_annual",
  subscriptionGroupIdentifier: "567",
  type: "Auto-Renewable Subscription",
  inAppOwnershipType: "PURCHASED",
  expiresDate: now + 86400000,
};
const renewal = { originalTransactionId: "789", environment: "Production", autoRenewStatus: 1 };
function fixture({
  settings = {},
  proof = {},
  latest = {},
  renew = {},
  status = 1,
  real = false,
} = {}) {
  const writes = [];
  const e = { ...env, ...settings };
  const environment = e.APPLE_STORE_ENVIRONMENT;
  const lib = {
    Environment: realApple.Environment,
    SignedDataVerifier: class {
      async verifyAndDecodeNotification(j) {
        assert.equal(j, "notice");
        return { notificationUUID: event, data: { signedTransactionInfo: "proof" } };
      }
      async verifyAndDecodeTransaction(j) {
        assert.ok(["proof", "current"].includes(j));
        return { ...tx, environment, ...(j === "proof" ? proof : latest) };
      }
      async verifyAndDecodeRenewalInfo(j) {
        assert.equal(j, "renew");
        return { ...renewal, environment, ...renew };
      }
    },
    AppStoreServerAPIClient: class {
      async getAllSubscriptionStatuses(original) {
        assert.equal(original, "789");
        return {
          bundleId: tx.bundleId,
          appAppleId: 6849996668,
          environment,
          data: [
            {
              subscriptionGroupIdentifier: "567",
              lastTransactions: [
                {
                  originalTransactionId: original,
                  status,
                  signedTransactionInfo: "current",
                  signedRenewalInfo: "renew",
                },
              ],
            },
          ],
        };
      }
    },
  };
  const fn = loadTs("src/lib/entitlements/apple.server.ts", {
    globals: { process: { env: e } },
    modules: {
      ...modules,
      "./apple-status": apple,
      "./store-sync.server": sync,
      "node:buffer": { Buffer },
      "@apple/app-store-server-library": real ? realApple : lib,
      "@/integrations/supabase/client.server": {
        supabaseAdmin: {
          rpc: async (n, p) => {
            writes.push([n, p]);
            return { data: true, error: null };
          },
        },
      },
    },
  });
  return {
    writes,
    send: (notice = false) =>
      fn.reconcile(
        new Request("https://example.invalid", {
          method: "POST",
          body: JSON.stringify(notice ? { signedPayload: "notice" } : { transaction: "proof" }),
        }),
        notice ? undefined : user,
      ),
  };
}
test("direct Apple restore and V2 notification require current, signed account-bound status", async () => {
  for (const notice of [false, true]) {
    const f = fixture();
    const r = await f.send(notice);
    assert.equal(r.status, 200);
    assert.equal((await r.json()).active, true);
    assert.equal(f.writes.length, 1);
    const [name, p] = f.writes[0];
    assert.equal(name, "apply_verified_apple_status");
    assert.equal(p._uid, user);
    assert.equal(p._state.plan, "annual");
    assert.equal(p._event, notice ? event : null);
  }
  assert.equal(sync.iapServerEnabled(env), false);
});
test("White Glove listing is pinned even without a runtime override", async () => {
  const valid = fixture({ settings: { APPLE_STORE_APP_ID: undefined } });
  assert.equal((await valid.send()).status, 200);
  for (const value of ["6700000001", "", "6849996669"]) {
    const wrong = fixture({ settings: { APPLE_STORE_APP_ID: value } });
    assert.equal((await wrong.send()).status, 404);
    assert.equal(wrong.writes.length, 0);
  }
});
test("direct mode refuses missing configuration, ambiguous ownership, unsupported products and foreign signatures", async () => {
  for (const opts of [
    { settings: { IAP_ENABLED: "false" } },
    { settings: { APPLE_STORE_PRIVATE_KEY: "" } },
    { settings: { IAP_HONOR_SANDBOX: "true" } },
    { proof: { appAccountToken: other } },
    { proof: { appAccountToken: undefined } },
    { proof: { bundleId: "foreign" } },
    { latest: { environment: "Sandbox" } },
    { latest: { inAppOwnershipType: "FAMILY_SHARED" } },
    { latest: { productId: "other" } },
    { latest: { appAccountToken: other } },
    { latest: { originalTransactionId: "111" } },
    { renew: { originalTransactionId: "112" } },
    { status: 77 },
  ]) {
    const f = fixture(opts);
    assert.ok(!(await f.send()).ok, JSON.stringify(opts));
    assert.equal(f.writes.length, 0);
  }
  const f = fixture({
    real: true,
    settings: {
      APPLE_STORE_ROOTS_BASE64: Buffer.from(
        (await import("node:tls")).rootCertificates[0],
      ).toString("base64"),
    },
  });
  assert.equal((await f.send()).status, 422);
  assert.equal((await f.send(true)).status, 503);
  assert.equal(f.writes.length, 0);
});
test("TestFlight sandbox never writes a production snapshot", async () => {
  const f = fixture({ settings: { APPLE_STORE_ENVIRONMENT: "Sandbox" } });
  assert.deepEqual(await (await f.send()).json(), { sandbox: true, active: false });
  assert.equal(f.writes.length, 0);
});
test("grace is bounded and billing retry, expiry, revocation and upgrade do not confer access", () => {
  const expired = { ...tx, expiresDate: now - 1 };
  for (const [row, status] of [
    [expired, 1],
    [tx, 2],
    [tx, 3],
    [tx, 5],
    [{ ...tx, isUpgraded: true }, 1],
    [{ ...tx, revocationDate: now }, 1],
  ]) {
    assert.equal(apple.snapshot(row, renewal, status, now).expires_at, null);
  }
  assert.equal(
    apple.snapshot(expired, { ...renewal, gracePeriodExpiresDate: now + 1000 }, 4, now).active,
    true,
  );
  assert.equal(
    apple.snapshot(expired, { ...renewal, gracePeriodExpiresDate: now - 1000 }, 4, now).active,
    false,
  );
});
test("tracked migration isolates owners, deduplicates and orders updates, refuses browser writes and honors revocation", (t) => {
  const db = startMigratedDatabase();
  if (db.skip) return t.skip(db.skip);
  t.after(() => db.stop());
  for (const f of [
    "drizzle/migrations/0002_store_entitlements.sql",
    "drizzle/migrations/0003_retire_store_entitlements.sql",
    "drizzle/migrations/0007_store_server_sync.sql",
    "drizzle/migrations/0008_apply_pending_0006_0007.sql",
  ]) {
    db.sql(fs.readFileSync(f, "utf8"));
  }
  db.sql(
    `insert into auth.users(id,email) values ('${user}','apple@example.invalid'),('${other}','other@example.invalid')`,
  );
  const migrate = "begin;\n" + fs.readFileSync("drizzle/migrations/0009_storekit2.sql", "utf8") + "\ncommit;";
  db.sql(`insert into public.store_entitlements(user_id,environment,snapshot_at) values ('${user}','live',now())`);
  assert.throws(() => db.sql(migrate), /Review existing live Apple ownership/);
  assert.equal(
    db.json("select has_function_privilege('service_role','public.apply_store_entitlement(jsonb)','execute') as ok")[0].ok,
    true,
  );
  db.sql(`delete from public.store_entitlements where user_id='${user}'`);
  db.sql(migrate);
  const apply = (who, time, active, id = randomUUID()) =>
    `select public.apply_verified_apple_status('${who}','789','${JSON.stringify({ ...apple.snapshot(tx, renewal, 1, now), snapshot_at: new Date(time).toISOString(), active })}','${id}') as ok`;
  const write = (...args) => db.json(apply(...args))[0].ok;
  const active = () =>
    db.json(`select public.has_active_subscription('${user}','live') as ok`)[0].ok;
  for (const role of ["anon", "authenticated"])
    assert.throws(
      () => db.sql("SET ROLE " + role + ";" + apply(user, now, true)),
      /permission denied/,
    );
  assert.throws(
    () => db.sql("SET ROLE service_role; select public.apply_store_entitlement('{}'::jsonb)"),
    /permission denied/,
  );
  db.sql("SET ROLE service_role;" + apply(user, now, true, event));
  assert.equal(active(), true);
  assert.equal(write(user, now + 10, false, event), false);
  assert.equal(active(), true);
  assert.throws(() => write(other, now + 50, true), /unique constraint/);
  assert.equal(write(user, now + 100, false), true);
  assert.equal(active(), false);
  assert.equal(write(user, now + 60, true), false);
  assert.equal(active(), false);
});
test("Apple sandbox cannot become Premium and the legacy provider is inactive in direct mode", () => {
  const merge = loadTs("src/lib/entitlements/merge.ts");
  assert.deepEqual(merge.appleEnvironmentsFrom({ ...env, IAP_HONOR_SANDBOX: "true" }), ["live"]);
  assert.equal(sync.iapServerEnabled(env), false);
});
test("all dashboard refresh controls disclose allowance use even on cached results", () => {
  for (const name of ["AIBrief", "CoachTip", "DailyReview", "RightNow", "TomorrowPreview"]) {
    const source = fs.readFileSync("src/components/" + name + "Card.tsx", "utf8");
    assert.match(source, /aria-description="Refreshing uses your AI allowance\."/);
    assert.match(source, /<\/header>\s*<p[^>]*>Refreshing uses your AI allowance\.<\/p>/);
  }
});
