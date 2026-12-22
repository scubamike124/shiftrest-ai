// logAIRequest: a failed usage insert is retried ONCE (the hold is already detached, so
// without the row the provider call would only be billed when the hold expires, 10 min later).
import assert from "node:assert/strict";
import test from "node:test";
import { makeLoader } from "./_ai-route-harness.mjs";

const USER = "00000000-0000-4000-8000-000000000001";
const HOLD_ID = "11111111-1111-4111-8111-111111111111";

function setup(results) {
  const errors = [];
  const { logAIRequest } = makeLoader(
    { "@supabase/supabase-js": {} },
    { setTimeout, clearTimeout, console: { error: (...a) => errors.push(a), warn() {} } },
  )("src/lib/ai/log.server.ts");
  const inserts = [];
  const admin = {
    from: (t) => ({
      insert: async (row) => {
        inserts.push({ t, row });
        const r = results[Math.min(inserts.length - 1, results.length - 1)];
        if (r instanceof Error) throw r;
        return r;
      },
    }),
  };
  return { logAIRequest, admin, inserts, errors };
}
const row = { user_id: USER, intent: "voice", model: "m", prompt_tokens: 10, completion_tokens: 5, latency_ms: 1, status: "ok" };
function hold() {
  const h = { units: 100, id: HOLD_ID, releases: 0 };
  h.release = async () => void h.releases++;
  return h;
}

test("insert fails once, retry succeeds: exactly one row stored, the hold is never released by hand", async () => {
  const { logAIRequest, admin, inserts, errors } = setup([{ error: { code: "08006", message: "connection" } }, { error: null }]);
  const h = hold();
  await logAIRequest(admin, row, h);
  assert.equal(inserts.length, 2, "one retry");
  assert.deepEqual(inserts[0].row, inserts[1].row);
  assert.equal(inserts[1].row.reservation_id, HOLD_ID, "the settling trigger consumes the hold once");
  assert.equal(h.release, undefined, "release detached before the insert");
  assert.equal(h.releases, 0);
  assert.equal(errors.length, 0, "a recovered failure is not an error");
});

test("insert fails twice: one structured error, no throw, the hold is left to expire", async () => {
  const { logAIRequest, admin, inserts, errors } = setup([
    { error: { code: "08006", message: "connection" } },
    { error: { code: "08006", message: "connection" } },
  ]);
  const h = hold();
  await assert.doesNotReject(logAIRequest(admin, row, h));
  assert.equal(inserts.length, 2, "never more than one retry");
  assert.equal(errors.length, 1, "exactly one logged error");
  const logged = JSON.stringify(errors[0]);
  assert.match(logged, /ai_log insert failed/);
  assert.match(logged, /08006/);
  assert.doesNotMatch(logged, /service_role|apikey|authorization|bearer/i);
  assert.equal(h.release, undefined, "hold not released: it expires by itself");
  assert.equal(h.releases, 0);
});

test("a thrown insert (network) is retried the same way and never reaches the caller", async () => {
  const { logAIRequest, admin, inserts, errors } = setup([new Error("socket hang up"), { error: null }]);
  await assert.doesNotReject(logAIRequest(admin, row, hold()));
  assert.equal(inserts.length, 2);
  assert.equal(errors.length, 0);
  const again = setup([new Error("down"), new Error("down")]);
  await assert.doesNotReject(again.logAIRequest(again.admin, row, hold()));
  assert.equal(again.errors.length, 1);
});

test("an ambiguous first failure that actually stored the row: the unique reservation index answers the retry, still one row", async () => {
  const { logAIRequest, admin, inserts, errors } = setup([
    { error: { code: "08006", message: "lost response" } },
    { error: { code: "23505", message: "duplicate key value violates unique constraint ai_log_reservation" } },
  ]);
  await logAIRequest(admin, row, hold());
  assert.equal(inserts.length, 2);
  assert.equal(errors.length, 0, "already recorded is success");
});

test("a first-try success makes exactly one insert; a row without a hold is retried as well", async () => {
  const ok = setup([{ error: null }]);
  await ok.logAIRequest(ok.admin, row, hold());
  assert.equal(ok.inserts.length, 1);
  const noHold = setup([{ error: { code: "x", message: "y" } }, { error: null }]);
  await noHold.logAIRequest(noHold.admin, row);
  assert.equal(noHold.inserts.length, 2);
  assert.equal("reservation_id" in noHold.inserts[0].row, false);
});

// ---- review follow-up: the settle trigger raises before the unique index is consulted -------

const MISSING = { code: "P0001", message: "Missing AI reservation" };

function setupVerify({ rowExists, selectFails = false, slow = false }) {
  const errors = [];
  const { logAIRequest } = makeLoader(
    { "@supabase/supabase-js": {} },
    {
      // the 2 s retry budget is shortened for the test clock
      setTimeout: (fn, ms) => setTimeout(fn, ms >= 1000 ? 20 : ms),
      clearTimeout,
      console: { error: (...a) => errors.push(a), warn() {} },
    },
  )("src/lib/ai/log.server.ts");
  const calls = { insert: 0, select: 0 };
  const admin = {
    from: () => ({
      insert: async () => {
        calls.insert++;
        if (calls.insert === 1) return { error: { code: "08006", message: "lost response" } };
        if (slow) return new Promise(() => {});
        return { error: MISSING };
      },
      select: () => ({
        eq: () => ({
          limit: async () => {
            calls.select++;
            if (selectFails) return { data: null, error: { message: "down" } };
            return { data: rowExists ? [{ id: 1 }] : [], error: null };
          },
        }),
      }),
    }),
  };
  return { logAIRequest, admin, calls, errors };
}

test("retry saw 'Missing AI reservation' and a row with this reservation_id exists: recorded, no error log", async () => {
  const t = setupVerify({ rowExists: true });
  await t.logAIRequest(t.admin, row, hold());
  assert.equal(t.calls.insert, 2);
  assert.equal(t.calls.select, 1, "verified with one cheap select");
  assert.equal(t.errors.length, 0);
});

test("retry saw 'Missing AI reservation' and no row exists: the structured error is logged", async () => {
  const t = setupVerify({ rowExists: false });
  await assert.doesNotReject(t.logAIRequest(t.admin, row, hold()));
  assert.equal(t.errors.length, 1);
  assert.match(JSON.stringify(t.errors[0]), /Missing AI reservation/);
});

test("a failing verification select is not treated as recorded", async () => {
  const t = setupVerify({ rowExists: true, selectFails: true });
  await t.logAIRequest(t.admin, row, hold());
  assert.equal(t.errors.length, 1);
});

test("the retry never holds the response open longer than the short budget", async () => {
  const t = setupVerify({ rowExists: false, slow: true });
  const started = Date.now();
  await t.logAIRequest(t.admin, row, hold());
  assert.ok(Date.now() - started < 500, "returned after the (test-shortened) budget, not never");
  assert.equal(t.errors.length, 1);
  const { LOG_RETRY_BUDGET_MS } = makeLoader({ "@supabase/supabase-js": {} })("src/lib/ai/log.server.ts");
  assert.ok(LOG_RETRY_BUDGET_MS <= 2000);
});

test("'Missing AI reservation' on the first attempt is retried, and only the retry is verified with a select", async () => {
  const errors = [];
  const { logAIRequest } = makeLoader({ "@supabase/supabase-js": {} }, { setTimeout, clearTimeout, console: { error: (...a) => errors.push(a), warn() {} } })("src/lib/ai/log.server.ts");
  const calls = { insert: 0, select: 0 };
  const admin = {
    from: () => ({
      insert: async () => (calls.insert++, { error: MISSING }),
      select: () => ({ eq: () => ({ limit: async () => (calls.select++, { data: [], error: null }) }) }),
    }),
  };
  await logAIRequest(admin, row, hold());
  assert.deepEqual(calls, { insert: 2, select: 1 });
  assert.equal(errors.length, 1);
});
