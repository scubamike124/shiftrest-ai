// Owner requirement: customers can SEE their AI allowance and when more frees up.
//
// The numbers come from the server's own source of truth (public.ai_remaining and
// the rolling 24 h public.ai_log window), never from a client counter. These
// tests run the REAL pure module, the REAL server loader (Supabase replaced by a
// small fake that implements the same rows and RPC semantics), the REAL refusal
// copy and the REAL client store. Nothing here changes a charge, a limit or a role.
import assert from "node:assert/strict";
import test from "node:test";
import { makeLoader, read } from "./_ai-route-harness.mjs";

const load = makeLoader(
  { "@supabase/supabase-js": { createClient: () => null } },
  { Response, setTimeout, clearTimeout, console },
);
const A = () => load("src/lib/ai/allowance.ts");
const store = () => load("src/lib/ai/allowance-store.ts");
const refusal = () => load("src/lib/ai/refusal.ts");
const server = () => load("src/lib/ai/allowance.server.ts");

const H = 3_600_000;
const NOW = Date.parse("2026-12-22T19:25:00.000Z");
const iso = (ms) => new Date(ms).toISOString();
const row = (agoMs, units, extra = {}) => ({
  created_at: iso(NOW - agoMs),
  allowance_units: units,
  prompt_tokens: units,
  completion_tokens: 0,
  ...extra,
});

// ------------------------------------------------------------ nextFreeFrom

test("nextFreeAt is when the oldest still-counted row ages out, with the units that free then", () => {
  const { nextFreeFrom } = A();
  // Oldest counted row is 21 h 50 m old: it frees in 2 h 10 m (= 21:35 UTC).
  const r = nextFreeFrom([row(1 * H, 400), row(21.8333333 * H, 1200), row(5 * H, 300)], NOW);
  assert.equal(Math.round((Date.parse(r.nextFreeAt) - NOW) / 60000), 130);
  assert.equal(r.nextFreeUnits, 1200);
});

test("rows already older than the 24 h window never count; a row exactly 24 h old is expired", () => {
  const { nextFreeFrom } = A();
  const r = nextFreeFrom([row(25 * H, 9000), row(24 * H, 7000), row(23 * H, 50)], NOW);
  assert.equal(r.nextFreeUnits, 50);
  assert.equal(Date.parse(r.nextFreeAt), NOW - 23 * H + 24 * H);
  assert.deepEqual(JSON.parse(JSON.stringify(nextFreeFrom([row(24 * H, 7000), row(30 * H, 1)], NOW))), {
    nextFreeAt: null,
    nextFreeUnits: 0,
  });
});

test("rows that cost nothing (errors, zero allowance_units) are not the next row to free", () => {
  const { nextFreeFrom } = A();
  const r = nextFreeFrom([row(23 * H, 0, { prompt_tokens: 500, status: "error" }), row(2 * H, 80)], NOW);
  assert.equal(r.nextFreeUnits, 80);
  assert.equal(Date.parse(r.nextFreeAt), NOW - 2 * H + 24 * H);
});

test("legacy rows without allowance_units count prompt + completion tokens", () => {
  const { nextFreeFrom, rowUnits } = A();
  const legacy = { created_at: iso(NOW - 3 * H), allowance_units: null, prompt_tokens: 40, completion_tokens: 2 };
  assert.equal(rowUnits(legacy), 42);
  assert.equal(nextFreeFrom([legacy], NOW).nextFreeUnits, 42);
});

test("rows created in the same instant free together; row order does not matter", () => {
  const { nextFreeFrom } = A();
  const t = NOW - 10 * H;
  const rows = [row(1 * H, 5), { ...row(10 * H, 100), created_at: iso(t) }, { ...row(10 * H, 30), created_at: iso(t) }];
  assert.equal(nextFreeFrom(rows, NOW).nextFreeUnits, 130);
  assert.equal(nextFreeFrom([...rows].reverse(), NOW).nextFreeUnits, 130);
});

test("holds (reservations) are ignored for nextFreeAt: they are not rows and expire on their own", () => {
  const { computeAllowance } = A();
  const s = computeAllowance({
    now: NOW,
    role: null,
    subscribed: false,
    prefCap: 15000,
    rows: [row(6 * H, 1000)],
    holdUnits: 14000,
  });
  // 15000 - 1000 - 14000 = 0 left, but the SETTLED usage is far below the cap:
  // not exhausted, and nothing claims a time when "more frees up".
  assert.equal(s.remaining, 0);
  assert.notEqual(s.state, "exhausted");
  assert.equal(Date.parse(s.nextFreeAt), NOW - 6 * H + 24 * H);
  assert.equal(s.nextFreeUnits, 1000);
});

// ---------------------------------------------------------- computeAllowance

const base = { now: NOW, role: null, subscribed: false, prefCap: null, rows: [], holdUnits: 0 };

test("capped account: default cap 15,000, 62% left, rolling 24 h", () => {
  const { computeAllowance } = A();
  const s = computeAllowance({ ...base, rows: [row(5 * H, 5700)] });
  assert.equal(s.unlimited, false);
  assert.equal(s.plan, "capped");
  assert.equal(s.cap, 15000);
  assert.equal(s.remaining, 9300);
  assert.equal(s.windowHours, 24);
  assert.equal(s.state, "ok");
  assert.equal(Date.parse(s.nextFreeAt), NOW - 5 * H + 24 * H);
  assert.equal(s.nextFreeUnits, 5700);
});

test("capped account honours the stored per-user cap", () => {
  const { computeAllowance } = A();
  assert.equal(computeAllowance({ ...base, prefCap: 40000 }).cap, 40000);
});

test("subscribed account: 500,000 cap regardless of the stored cap", () => {
  const { computeAllowance } = A();
  const s = computeAllowance({ ...base, subscribed: true, prefCap: 15000, rows: [row(H, 125000)] });
  assert.equal(s.plan, "subscribed");
  assert.equal(s.cap, 500000);
  assert.equal(s.remaining, 375000);
});

test("admin and tester roles are unlimited", () => {
  const { computeAllowance } = A();
  for (const role of ["tester", "admin"]) {
    const s = computeAllowance({ ...base, role, rows: [row(H, 10_000_000)] });
    assert.equal(s.unlimited, true);
    assert.equal(s.state, "unlimited");
    assert.equal(s.remaining, null);
    assert.equal(s.cap, null);
    assert.equal(s.nextFreeAt, null);
    assert.equal(s.role, role);
  }
});

test("exhausted: remaining 0, state exhausted, next-free time and units", () => {
  const { computeAllowance } = A();
  const s = computeAllowance({ ...base, rows: [row(21.8333333 * H, 3000), row(2 * H, 12000)] });
  assert.equal(s.remaining, 0);
  assert.equal(s.state, "exhausted");
  assert.equal(Math.round((Date.parse(s.nextFreeAt) - NOW) / 60000), 130);
  assert.equal(s.nextFreeUnits, 3000);
});

test("over-cap usage never produces a negative remaining", () => {
  const { computeAllowance } = A();
  assert.equal(computeAllowance({ ...base, rows: [row(H, 99999)] }).remaining, 0);
});

test("the server's own ai_remaining value wins over the client-side arithmetic", () => {
  const { computeAllowance } = A();
  const s = computeAllowance({ ...base, rows: [row(H, 1000)], serverRemaining: 7777 });
  assert.equal(s.remaining, 7777);
  assert.equal(computeAllowance({ ...base, rows: [], serverRemaining: 999999 }).remaining, 15000);
});

test("low state under 20% left", () => {
  const { computeAllowance } = A();
  assert.equal(computeAllowance({ ...base, rows: [row(H, 12500)] }).state, "low");
});

// ------------------------------------------------------------------ copy

const fmt = (nextIso, now, tz) =>
  A().formatNextFree(nextIso, now, { timeZone: tz, locale: "en-US" });

test("next-free time is shown in the user's own time zone, with a relative estimate", () => {
  const next = "2026-12-22T21:35:00.000Z";
  assert.equal(fmt(next, NOW, "America/New_York").sentence, "4:35 PM (about 2 h 10 m)");
  assert.equal(fmt(next, NOW, "America/Los_Angeles").sentence, "1:35 PM (about 2 h 10 m)");
  assert.equal(fmt(next, NOW, "Asia/Kolkata").sentence, "3:05 AM (about 2 h 10 m)");
});

test("a time on another local calendar day says tomorrow", () => {
  const out = fmt("2026-12-23T05:00:00.000Z", Date.parse("2026-12-22T17:00:00.000Z"), "America/New_York");
  assert.equal(out.sentence, "tomorrow at 12:00 AM (about 12 h)");
});

test("relative wording at the small end", () => {
  const t = (secs) => fmt(iso(NOW + secs * 1000), NOW, "UTC").sentence;
  assert.match(t(30), /\(less than a minute\)/);
  assert.match(t(45 * 60), /\(about 45 min\)/);
  assert.match(t(2 * 3600), /\(about 2 h\)/);
});

test("refusal copy: 'More frees up at 4:35 PM (about 2 h 10 m).' in the user's time zone", () => {
  const { describeAIRefusal } = refusal();
  const d = describeAIRefusal(
    429,
    { code: "daily_limit", next_free_at: "2026-12-22T21:35:00.000Z", window_hours: 24 },
    { native: false, now: NOW, timeZone: "America/New_York", locale: "en-US" },
  );
  assert.equal(d.kind, "daily_limit");
  assert.equal(d.title, "You've used your AI allowance for now.");
  assert.match(d.description, /^More frees up at 4:35 PM \(about 2 h 10 m\)\./);
  assert.match(d.chatMessage, /^You've used your AI allowance for now\. More frees up at 4:35 PM \(about 2 h 10 m\)\./);
  assert.equal(d.offerUpgrade, true);
  const la = describeAIRefusal(
    429,
    { code: "daily_limit", resets_at: "2026-12-22T21:35:00.000Z" },
    { native: true, now: NOW, timeZone: "America/Los_Angeles", locale: "en-US" },
  );
  assert.match(la.description, /1:35 PM/);
  assert.equal(la.offerUpgrade, false, "no upgrade prompt inside the native app");
  assert.doesNotMatch(la.description + la.chatMessage, /upgrade/i);
});

test("refusal copy falls back to the existing text when no usable time is sent", () => {
  const { describeAIRefusal } = refusal();
  const old = describeAIRefusal(429, { code: "daily_limit", window_hours: 24 }, { native: false });
  assert.match(old.description, /^It frees up over the next 24 hours\./);
  assert.match(old.chatMessage, /last 24 hours\. It doesn't reset at midnight/);
  for (const bad of ["", "not a date", null, 12, {}]) {
    const d = describeAIRefusal(429, { code: "daily_limit", next_free_at: bad }, { native: false });
    assert.equal(d.description, old.description);
    assert.equal(d.chatMessage, old.chatMessage);
  }
});

test("a next-free time that has already passed says more should be free now", () => {
  const { describeAIRefusal } = refusal();
  const d = describeAIRefusal(
    429,
    { code: "daily_limit", next_free_at: iso(NOW - 60_000) },
    { native: false, now: NOW, timeZone: "UTC", locale: "en-US" },
  );
  assert.match(d.description, /More should be free now/);
  assert.doesNotMatch(d.description, /frees up at/);
});

test("dailyLimitBody stays backward compatible and carries the next-free time", () => {
  const { dailyLimitBody, AI_REFUSAL } = refusal();
  assert.deepEqual(Object.keys(dailyLimitBody()).sort(), ["code", "error", "window_hours"]);
  assert.equal(dailyLimitBody().code, AI_REFUSAL.DAILY_LIMIT);
  const b = dailyLimitBody({ nextFreeAt: "2026-12-22T21:35:00.000Z", nextFreeUnits: 1200 });
  assert.equal(b.next_free_at, "2026-12-22T21:35:00.000Z");
  assert.equal(b.resets_at, "2026-12-22T21:35:00.000Z");
  assert.equal(b.next_free_units, 1200);
  assert.equal(b.window_hours, 24);
  assert.equal(b.code, "daily_limit");
});

// ---------------------------------------------------- server loader (fake DB)

const U = "22222222-2222-4222-8222-222222222222";
const OTHER = "33333333-3333-4333-8333-333333333333";

/** A fake service-role client with the same rows and RPC semantics as Postgres. */
function fakeAdmin({
  roles = [],
  subscribed = false,
  cap = null,
  rows = [],
  holds = [],
  remainingRpc = "sql", // "sql" | "denied" | "fixed:<n>"
  logsError = false,
  subDenied = false,
  userId = U,
} = {}) {
  const calls = [];
  const settled = () =>
    rows
      .filter((r) => r.user_id === userId && Date.parse(r.created_at) > NOW - 24 * H)
      .reduce((n, r) => n + (r.allowance_units ?? r.prompt_tokens + r.completion_tokens), 0);
  const held = () => holds.filter((h) => h.user_id === userId && Date.parse(h.expires_at) > NOW).reduce((n, h) => n + h.units, 0);
  const sqlRemaining = () => {
    if (roles.length) return 9223372036854775807;
    const c = subscribed ? 500000 : (cap ?? 15000);
    return Math.max(0, c - settled() - held());
  };
  const rpc = async (name, args) => {
    calls.push(["rpc", name, args]);
    const who = args?._user_id ?? args?.user_uuid;
    if (who && who !== userId) return { data: false, error: null };
    // docs/storekit not applied: the daily allowance of before (with it: access-and-allowance.test.mjs).
    if (name === "app_access") return { data: null, error: { code: "PGRST202", message: "" } };
    if (name === "has_role") return { data: roles.includes(args._role), error: null };
    if (name === "has_active_subscription") {
      if (subDenied) return { data: null, error: { code: "42501", message: "permission denied" } };
      return { data: subscribed && args.check_env === "live", error: null };
    }
    if (name === "ai_remaining") {
      if (remainingRpc === "denied") return { data: null, error: { code: "42501", message: "permission denied" } };
      if (remainingRpc.startsWith("fixed:")) return { data: Number(remainingRpc.slice(6)), error: null };
      return { data: sqlRemaining(), error: null };
    }
    throw new Error("unexpected rpc " + name);
  };
  const from = (table) => {
    const q = { table, filters: [], cols: "" };
    const b = {
      select(cols) { q.cols = cols; return b; },
      eq(col, v) { q.filters.push(["eq", col, v]); return b; },
      gt(col, v) { q.filters.push(["gt", col, v]); return b; },
      order() { return b; },
      limit() { return b; },
      maybeSingle: async () => {
        calls.push(["from", table, q.filters]);
        return { data: table === "user_prefs" && cap != null ? { ai_daily_token_cap: cap } : null, error: null };
      },
      then(res, rej) {
        calls.push(["from", table, q.filters]);
        const src = table === "ai_log" ? rows : table === "ai_reservations" ? holds : [];
        if (table === "ai_log" && logsError) return Promise.resolve({ data: null, error: { message: "boom" } }).then(res, rej);
        const out = src.filter((r) =>
          q.filters.every(([op, col, v]) =>
            op === "eq" ? r[col] === v : Date.parse(r[col]) > Date.parse(v),
          ),
        );
        return Promise.resolve({ data: out, error: null }).then(res, rej);
      },
    };
    return b;
  };
  return { rpc, from, calls };
}
const logRow = (agoMs, units, user = U) => ({ ...row(agoMs, units), user_id: user });

test("loader: capped user, numbers come from the server's ai_remaining and the ai_log window", async () => {
  const admin = fakeAdmin({ rows: [logRow(5 * H, 5700), logRow(30 * H, 9999), logRow(2 * H, 800, OTHER)] });
  const s = await server().loadAllowance(admin, U, NOW);
  assert.equal(s.cap, 15000);
  assert.equal(s.remaining, 9300, "another user's rows and expired rows are not counted");
  assert.equal(s.nextFreeUnits, 5700);
  assert.ok(admin.calls.some((c) => c[1] === "ai_remaining"), "asks the server's ai_remaining");
  for (const c of admin.calls.filter((c) => c[0] === "from")) {
    assert.ok(c[2].some((f) => f[0] === "eq" && f[1] === "user_id" && f[2] === U), `${c[1]} is filtered to this user`);
  }
});

test("loader: subscribed 500,000, tester unlimited, admin unlimited", async () => {
  const sub = await server().loadAllowance(fakeAdmin({ subscribed: true, rows: [logRow(H, 1000)] }), U, NOW);
  assert.equal(sub.cap, 500000);
  assert.equal(sub.remaining, 499000);
  for (const role of ["tester", "admin"]) {
    const s = await server().loadAllowance(fakeAdmin({ roles: [role] }), U, NOW);
    assert.equal(s.unlimited, true);
    assert.equal(s.state, "unlimited");
    assert.equal(s.role, role);
  }
});

test("loader: exhausted account reports the next-free time", async () => {
  const admin = fakeAdmin({ rows: [logRow(22 * H, 4000), logRow(3 * H, 11500)] });
  const s = await server().loadAllowance(admin, U, NOW);
  assert.equal(s.state, "exhausted");
  assert.equal(s.remaining, 0);
  assert.equal(Date.parse(s.nextFreeAt), NOW - 22 * H + 24 * H);
  assert.equal(s.nextFreeUnits, 4000);
});

test("loader: live holds lower remaining (as ai_remaining does) but never mean exhausted or a reset time", async () => {
  const admin = fakeAdmin({ rows: [logRow(H, 1000)], holds: [{ user_id: U, units: 14000, expires_at: iso(NOW + 5 * 60_000) }] });
  const s = await server().loadAllowance(admin, U, NOW);
  assert.equal(s.remaining, 0);
  assert.notEqual(s.state, "exhausted");
});

test("loader: if ai_remaining cannot be called, the same arithmetic is done from the tables", async () => {
  const rows = [logRow(5 * H, 5700)];
  const holds = [{ user_id: U, units: 300, expires_at: iso(NOW + 60_000) }, { user_id: U, units: 999, expires_at: iso(NOW - 60_000) }];
  const viaRpc = await server().loadAllowance(fakeAdmin({ rows, holds }), U, NOW);
  const viaTables = await server().loadAllowance(fakeAdmin({ rows, holds, remainingRpc: "denied" }), U, NOW);
  assert.equal(viaTables.remaining, viaRpc.remaining);
  assert.equal(viaTables.remaining, 15000 - 5700 - 300);
});

test("loader: if the subscription lookup is locked down, the cap is derived from ai_remaining, never guessed", async () => {
  const rows = [logRow(H, 125000)];
  const sub = await server().loadAllowance(fakeAdmin({ subscribed: true, subDenied: true, rows }), U, NOW);
  assert.equal(sub.cap, 500000);
  assert.equal(sub.remaining, 375000);
  const capped = await server().loadAllowance(fakeAdmin({ subDenied: true, rows: [logRow(H, 5700)] }), U, NOW);
  assert.equal(capped.cap, 15000);
  // Neither the subscription nor ai_remaining available: say so.
  await assert.rejects(
    server().loadAllowance(fakeAdmin({ subDenied: true, remainingRpc: "denied" }), U, NOW),
    /allowance_unavailable/,
  );
});

test("loader: an unreadable usage log is an error, never a made-up number", async () => {
  await assert.rejects(server().loadAllowance(fakeAdmin({ logsError: true }), U, NOW), /allowance_unavailable/);
});

test("requireAIBudget: the 429 body carries the real next-free time; lookup failure keeps the plain body", async () => {
  const { requireAIBudget } = load("src/lib/ai/log.server.ts");
  const wall = Date.now();
  const at = (agoMs, units) => ({ ...logRow(0, units), created_at: iso(wall - agoMs) });
  const admin = fakeAdmin({ rows: [at(22 * H, 4000), at(3 * H, 11500)] });
  const orig = admin.rpc;
  admin.rpc = (name, args) => (name === "has_ai_budget" ? Promise.resolve({ data: false, error: null }) : orig(name, args));
  const res = await requireAIBudget(U, admin);
  assert.equal(res.status, 429);
  const body = await res.json();
  assert.equal(body.code, "daily_limit");
  assert.equal(Date.parse(body.next_free_at), Date.parse(body.resets_at));
  assert.ok(Math.abs(Date.parse(body.next_free_at) - (wall + 2 * H)) < 60_000);
  assert.equal(body.next_free_units, 4000);
  // lookup failure: same refusal as before, no time.
  const broken = fakeAdmin({ logsError: true });
  const o2 = broken.rpc;
  broken.rpc = (name, args) => (name === "has_ai_budget" ? Promise.resolve({ data: false, error: null }) : o2(name, args));
  const plain = await (await requireAIBudget(U, broken)).json();
  assert.equal(plain.code, "daily_limit");
  assert.equal(plain.next_free_at, undefined);
  // an account with budget is not refused and is not read.
  const ok = fakeAdmin();
  const o3 = ok.rpc;
  ok.rpc = (name, args) => (name === "has_ai_budget" ? Promise.resolve({ data: true, error: null }) : o3(name, args));
  assert.equal(await requireAIBudget(U, ok), null);
  assert.equal(ok.calls.filter((c) => c[0] === "from").length, 0);
});

test("the server function is read-only, POST (never cached) and scoped to the signed-in user", () => {
  const src = read("src/lib/ai/allowance.functions.ts");
  assert.match(src, /createServerFn\(\{ method: "POST" \}\)/);
  assert.match(src, /middleware\(\[requireSupabaseAuth\]\)/);
  assert.match(src, /context\.userId/);
  assert.doesNotMatch(src, /inputValidator/, "the caller cannot name another user");
  const loader = read("src/lib/ai/allowance.server.ts");
  assert.doesNotMatch(loader, /\.(insert|update|upsert|delete)\(/);
  assert.doesNotMatch(loader, /reserve_ai_budget|release_ai_budget|has_ai_budget/);
});

// ---------------------------------------------------------------- meter view

const snap = (over) => ({
  unlimited: false,
  role: null,
  plan: "capped",
  cap: 15000,
  remaining: 9300,
  windowHours: 24,
  nextFreeAt: "2026-12-22T21:35:00.000Z",
  nextFreeUnits: 1200,
  state: "ok",
  checkedAt: iso(NOW),
  ...over,
});
const view = (s, status = "ready") =>
  A().meterView({ status, snapshot: s }, { now: NOW, timeZone: "America/New_York", locale: "en-US" });

test("meter wording: capped, subscribed, unlimited, exhausted, checking, error", () => {
  assert.equal(view(snap()).label, "AI allowance: 62% left");
  assert.match(view(snap()).detail, /24 h/);
  assert.equal(view(snap({ plan: "subscribed", cap: 500000, remaining: 250000 })).label, "AI allowance: 50% left");
  assert.equal(view(snap({ unlimited: true, role: "tester", cap: null, remaining: null, state: "unlimited", nextFreeAt: null })).label, "AI allowance: Unlimited (tester)");
  const ex = view(snap({ remaining: 0, state: "exhausted" }));
  assert.match(ex.label, /used up for now/);
  assert.match(ex.detail, /More frees up at 4:35 PM \(about 2 h 10 m\)/);
  assert.equal(view(null, "checking").label, "AI allowance: checking…");
  assert.match(view(null, "error").label, /couldn't check/i);
});

test("meter never shows 0% while something is left or 100% once something is used", () => {
  assert.equal(view(snap({ remaining: 20 })).percent, 1);
  assert.equal(view(snap({ remaining: 14990 })).percent, 99);
  assert.equal(view(snap({ remaining: 15000 })).percent, 100);
  assert.equal(view(snap({ remaining: 0, state: "exhausted" })).percent, 0);
});

test("a checking meter shows no number at all, even if an old snapshot is present", () => {
  const v = view(snap(), "checking");
  assert.equal(v.percent, null);
  assert.doesNotMatch(v.label + v.detail, /\d+%/);
});

// -------------------------------------------------------------------- store

function fakeServer() {
  const rows = [];
  let calls = 0;
  return {
    rows,
    get calls() { return calls; },
    paid(units) { rows.push(row(60_000, units)); },
    fetch: async () => {
      calls++;
      return A().computeAllowance({ now: NOW, role: null, subscribed: false, prefCap: null, rows, holdUnits: 0 });
    },
  };
}
function makeStore(srv, extra = {}) {
  const timers = [];
  const s = store().createAllowanceStore({
    fetchSnapshot: srv.fetch,
    schedule: (fn) => timers.push(fn),
    ...extra,
  });
  const flush = async () => {
    while (timers.length) await timers.shift()();
    await new Promise((r) => setTimeout(r, 0));
  };
  return { s, flush, timers };
}
const shown = (s) => A().meterView(s.getView(), { now: NOW, timeZone: "UTC", locale: "en-US" });

test("store: after a paid call the meter says 'checking' and then equals the server value", async () => {
  const srv = fakeServer();
  const { s, flush } = makeStore(srv);
  s.setUser(U);
  await flush();
  assert.equal(shown(s).label, "AI allowance: 100% left");
  srv.paid(5700);
  s.markUsed();
  assert.equal(shown(s).label, "AI allowance: checking…", "never the stale 100%");
  await flush();
  const server = await srv.fetch();
  assert.equal(s.getView().snapshot.remaining, server.remaining);
  assert.equal(shown(s).label, "AI allowance: 62% left");
});

test("store: after a refusal (allowance used up) the meter shows the server's exhausted state and time", async () => {
  const srv = fakeServer();
  const { s, flush } = makeStore(srv);
  s.setUser(U);
  await flush();
  srv.paid(15000);
  s.markUsed(); // what aiFetch does for the 429 as well as for a success
  await flush();
  assert.equal(s.getView().snapshot.state, "exhausted");
  assert.equal(s.getView().snapshot.remaining, 0);
  assert.match(shown(s).detail, /More frees up at/);
});

test("store: foreground, online and polling all re-read the server; a failed read says so, never a stale number", async () => {
  const srv = fakeServer();
  const { s, flush } = makeStore(srv);
  s.setUser(U);
  await flush();
  const before = srv.calls;
  s.refresh();
  await flush();
  assert.equal(srv.calls, before + 1);
  const failing = { fetch: async () => { throw new Error("offline"); }, calls: 0, rows: [] };
  const f = makeStore(failing);
  f.s.setUser(U);
  await f.flush();
  assert.equal(f.s.getView().status, "error");
  assert.equal(f.s.getView().snapshot, null);
});

test("store: a different signed-in user never sees the previous user's number", async () => {
  const srvA = fakeServer();
  srvA.paid(14000);
  let current = srvA;
  const { s, flush } = makeStore({ fetch: () => current.fetch(), rows: [] });
  s.setUser("A");
  await flush();
  assert.equal(s.getView().snapshot.state, "low");
  const srvB = fakeServer();
  current = srvB;
  s.setUser("B");
  assert.equal(s.getView().snapshot, null, "A's number is gone the instant B signs in");
  assert.equal(s.getView().status, "checking");
  await flush();
  assert.equal(s.getView().snapshot.remaining, 15000);
  s.setUser(null);
  assert.equal(s.getView().snapshot, null);
});

test("store: a slow answer for the previous user is dropped", async () => {
  let release;
  const slow = new Promise((r) => (release = r));
  const first = A().computeAllowance({ now: NOW, role: null, subscribed: false, prefCap: null, rows: [row(H, 14000)], holdUnits: 0 });
  const fresh = A().computeAllowance({ now: NOW, role: null, subscribed: false, prefCap: null, rows: [], holdUnits: 0 });
  let n = 0;
  const { s, flush } = makeStore({ fetch: () => (n++ === 0 ? slow.then(() => first) : Promise.resolve(fresh)), rows: [] });
  s.setUser("A");
  s.setUser("B");
  await flush();
  release();
  await flush();
  assert.equal(s.getView().snapshot.remaining, 15000);
});

// ------------------------------------------------------------------- wiring

test("paid calls trigger a re-read; the meter is on Settings, the Companion has only the notice; copy is accessible", () => {
  const consent = read("src/lib/ai/consent-client.ts");
  assert.match(consent, /notifyAIUsage\(\)/, "aiFetch tells the meter a paid call just ended");
  assert.match(read("src/routes/settings.companion.tsx"), /<AllowanceMeter/);
  for (const page of ["src/routes/companion.tsx", "src/components/companion/LiveCompanion.tsx"]) {
    assert.match(read(page), /<AllowanceNotice \/>/);
    assert.doesNotMatch(read(page), /<AllowanceMeter|Rolling|Privacy summary|Mic only when/);
  }
  const hook = read("src/hooks/use-ai-allowance.ts");
  assert.match(hook, /visibilitychange/, "refetch on app foreground");
  assert.match(hook, /"online"/);
  const comp = read("src/components/ai/AllowanceMeter.tsx");
  assert.match(comp, /role="progressbar"/);
  assert.match(comp, /aria-valuenow/);
  assert.match(comp, /aria-live="polite"/);
  assert.match(comp, /min-w-0|truncate|break-words/, "wraps at iPhone width");
});

test("the Companion says nothing about the allowance until fewer than two replies are left", () => {
  const { allowanceNotice } = load("src/lib/ai/allowance.ts");
  const now = Date.parse("2026-12-26T18:00:00Z");
  const say = (snapshot, status = "ready") =>
    allowanceNotice(
      {
        status,
        snapshot: { unlimited: false, state: "ok", nextFreeAt: "2026-12-26T20:10:00.000Z", ...snapshot },
      },
      { now, timeZone: "UTC", locale: "en-US" },
    );
  assert.equal(say({ remaining: 15000 }), null);
  assert.equal(say({ remaining: 4400 }), null);
  assert.equal(say({ remaining: 3000, state: "low" }, "checking"), null);
  assert.equal(say({ unlimited: true, remaining: null, state: "unlimited" }), null);
  assert.equal(
    say({ remaining: 4399 }),
    "Your AI allowance is nearly used up. More is free at 8:10 PM (about 2 h 10 m).",
  );
  assert.match(say({ remaining: 2199, state: "low" }), /used up for now/);
  assert.equal(say({ remaining: 0, state: "exhausted", nextFreeAt: null }), "Your AI allowance is used up for now.");
});

test("no migration, limit, role or charge code is touched by the meter", () => {
  for (const f of ["src/lib/ai/allowance.ts", "src/lib/ai/allowance.server.ts", "src/lib/ai/allowance.functions.ts", "src/lib/ai/allowance-store.ts"]) {
    assert.doesNotMatch(read(f), /CREATE (OR REPLACE )?FUNCTION|ALTER TABLE|INSERT INTO/i, f);
  }
});
