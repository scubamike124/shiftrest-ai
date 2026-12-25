// What the deletion prompt says must match what the database really deletes, and
// a subscription Stripe did not cancel must reach the owner: the local row that
// names it is deleted with the account.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import test from "node:test";
import { loadTs } from "./_load-ts.mjs";

const read = (p) => readFileSync(new URL("../" + p, import.meta.url), "utf8");

test("billing rows, legal acceptances and logs are deleted with the account, and nothing says otherwise", () => {
  const dir = new URL("../supabase/migrations/", import.meta.url);
  const sql = readdirSync(dir).map((f) => readFileSync(new URL(f, dir), "utf8")).join("\n");
  for (const t of ["subscriptions", "legal_acceptances", "ai_log", "notification_log"]) {
    const m = new RegExp(`CREATE TABLE (?:IF NOT EXISTS )?public\\.${t}\\s*\\(([\\s\\S]*?)\\n\\);`, "i").exec(sql);
    assert.match(m[1], /user_id[^,\n]*REFERENCES auth\.users\(id\) ON DELETE CASCADE/i, t);
  }
  const texts = read("src/routes/profile.tsx") + read("src/lib/account.functions.ts");
  assert.doesNotMatch(texts, /legal acceptance log|canceled subscription records|retained as legal audit log/i);
  assert.equal(read("src/routes/profile.tsx").match(/log of the emails sent to your address/g).length, 2);
});

function deletion({ stripeFails, rpcError = null }) {
  const alerts = [];
  const order = [];
  const table = () => ({
    select: () => ({ eq: async () => ({ data: [{ stripe_subscription_id: "sub_1", environment: "live", status: "active" }] }) }),
    delete: () => ({ eq: async () => ({ error: null }) }),
    update: () => ({ eq: async () => ({ error: null }) }),
  });
  const modules = {
    "@tanstack/react-start": { createServerFn: () => ({ middleware() { return this; }, handler: (fn) => fn }) },
    "@/integrations/supabase/auth-middleware": { requireSupabaseAuth: {} },
    "@/integrations/supabase/client.server": {
      supabaseAdmin: {
        from: table,
        auth: { admin: { getUserById: async () => ({ data: { user: { email: "sam@example.test" } } }), deleteUser: async () => (order.push("deleteUser"), { error: null }) } },
        rpc: async (name, args) => (order.push(`${name} ${args._user_id}`), { error: rpcError }),
      },
    },
    "@/lib/stripe.server": {
      createStripeClient: () => ({ subscriptions: { cancel: async () => { if (stripeFails) throw new Error("down"); } } }),
    },
    "@/lib/entitlements/store-errors": loadTs("src/lib/entitlements/store-errors.ts"),
    "@/lib/email/send.server": { sendTransactionalEmailServer: async () => undefined },
    "@/lib/ops/alert.server": { notifyOwner: async (a) => void alerts.push(a) },
  };
  const { deleteAccountFn } = loadTs("src/lib/account.functions.ts", { modules, globals: { console: { error() {} } } });
  return deleteAccountFn({ context: { userId: "u1" } }).then((result) => ({ result, alert: alerts[0], alerts, order }));
}

test("a failed Stripe cancellation does not block the deletion but alerts the owner with the subscription", async () => {
  const { result, alert } = await deletion({ stripeFails: true });
  assert.equal(result.ok, true);
  assert.equal(alert.severity, "critical");
  assert.match(alert.message, /did not cancel sub_1: cancel by hand/);
});

test("a normal deletion raises no alarm, and the alert keeps no email address of the deleted person", async () => {
  const { alert, alerts } = await deletion({ stripeFails: false });
  assert.equal(alert.severity, "warning");
  assert.doesNotMatch(JSON.stringify(alerts), /example\.test/);
});

test("the free 24 hours are remembered just before the account goes, and a failure there never stops the deletion", async () => {
  for (const rpcError of [null, { code: "PGRST202" }, { code: "57014" }]) {
    const { result, order } = await deletion({ stripeFails: false, rpcError });
    assert.equal(result.ok, true);
    assert.deepEqual(order, ["free_access_remember u1", "deleteUser"]);
  }
});
