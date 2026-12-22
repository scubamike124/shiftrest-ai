// Owner requirement: cached dashboard results must NEVER mix data between accounts.
//
// Cached cards live in localStorage under rpai:offline:v1:<scope>:<userId>. These
// tests prove the layer around that key: a different user on the same device,
// sign-out then sign-in as someone else, a copied/forged entry, and corrupted
// entries. The REAL cache, cache-guard and dashboard-ai modules run; only
// localStorage and the auth event source are replaced.
import assert from "node:assert/strict";
import test from "node:test";
import { makeLoader, read } from "./_ai-route-harness.mjs";

function world() {
  const map = new Map();
  const ls = {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: (k) => map.delete(k),
    key: (i) => [...map.keys()][i] ?? null,
    get length() { return map.size; },
  };
  const load = makeLoader(
    { "@tanstack/react-query": { useQuery: () => ({}) } },
    { window: { localStorage: ls }, localStorage: ls },
  );
  const cache = load("src/lib/offline/cache.ts");
  const guard = load("src/lib/offline/cache-guard.ts");
  const dash = load("src/lib/dashboard-ai.ts");
  return { map, ls, cache, guard, dash };
}

/** A tiny stand-in for supabase.auth.onAuthStateChange. */
function fakeAuth() {
  const subs = new Set();
  return {
    onAuthStateChange(cb) {
      subs.add(cb);
      return { data: { subscription: { unsubscribe: () => subs.delete(cb) } } };
    },
    emit(event, uid) {
      for (const cb of [...subs]) cb(event, uid ? { user: { id: uid } } : null);
    },
    get listeners() { return subs.size; },
  };
}

const card = (text) => ({ period: "p", schedule: "s", data: { action: text } });

test("two users on one device: each reads only their own cached result", () => {
  const { cache } = world();
  cache.lsSet("dashboard:right_now", "A", card("A's plan"));
  cache.lsSet("dashboard:right_now", "B", card("B's plan"));
  assert.equal(cache.lsGet("dashboard:right_now", "A").value.data.action, "A's plan");
  assert.equal(cache.lsGet("dashboard:right_now", "B").value.data.action, "B's plan");
  assert.equal(cache.lsGet("dashboard:right_now", "C"), null);
  assert.equal(cache.lsGet("dashboard:right_now", null), null);
});

test("a stored entry that names a different user is never returned and is removed", () => {
  const { cache, map } = world();
  cache.lsSet("dashboard:right_now", "A", card("A's plan"));
  // Someone copies A's value under B's key (a bug, a restore, a hand edit).
  const [k, v] = [...map.entries()][0];
  map.set(k.replace(/:A$/, ":B"), v);
  assert.equal(cache.lsGet("dashboard:right_now", "B"), null);
  assert.equal(map.has(k.replace(/:A$/, ":B")), false, "the forged entry is deleted");
  assert.notEqual(cache.lsGet("dashboard:right_now", "A"), null, "A's own entry is untouched");
});

test("sign-out removes every signed-in user's cached cards (anonymous keys are not another user's)", () => {
  const { cache, guard, map } = world();
  const auth = fakeAuth();
  guard.installOfflineCacheGuard(auth);
  auth.emit("SIGNED_IN", "A");
  cache.lsSet("dashboard:right_now", "A", card("A's plan"));
  cache.lsSet("dashboard:insights", "A", card("A's brief"));
  assert.notEqual(cache.lsGet("dashboard:right_now", "A"), null);
  auth.emit("SIGNED_OUT", null);
  assert.equal(cache.lsGet("dashboard:right_now", "A"), null);
  assert.equal(cache.lsGet("dashboard:insights", "A"), null);
  assert.deepEqual([...map.keys()].filter((k) => k.startsWith("rpai:offline:v1:")), []);
});

test("sign-out as A then sign-in as B: B sees nothing of A's", () => {
  const { cache, guard, dash } = world();
  const auth = fakeAuth();
  guard.installOfflineCacheGuard(auth);
  auth.emit("SIGNED_IN", "A");
  dash.dashboardQuery("right_now", "A", async () => "x"); // read path
  cache.lsSet("dashboard:right_now", "A", card("A's plan"));
  auth.emit("SIGNED_OUT", null);
  auth.emit("SIGNED_IN", "B");
  assert.equal(dash.dashboardQuery("right_now", "B", async () => "x").initialData, undefined);
  assert.equal(cache.lsGet("dashboard:right_now", "B"), null);
});

test("account switch without a sign-out event: signing in as B purges A's leftovers", () => {
  const { cache, guard, map } = world();
  cache.lsSet("dashboard:right_now", "A", card("A's plan"));
  cache.lsSet("dashboard:daily_review", "A", card("A's recap"));
  cache.lsSet("dashboard:right_now", "B", card("B's plan"));
  const auth = fakeAuth();
  guard.installOfflineCacheGuard(auth);
  auth.emit("SIGNED_IN", "B");
  assert.equal(cache.lsGet("dashboard:right_now", "A"), null);
  assert.equal(cache.lsGet("dashboard:daily_review", "A"), null);
  assert.equal(cache.lsGet("dashboard:right_now", "B").value.data.action, "B's plan", "B keeps their own");
  assert.equal([...map.keys()].filter((k) => k.endsWith(":A")).length, 0);
});

test("the guard also purges at install time when a session already exists for another user", () => {
  const { cache, guard } = world();
  cache.lsSet("dashboard:right_now", "A", card("A's plan"));
  const auth = fakeAuth();
  guard.installOfflineCacheGuard(auth, "B"); // current user known synchronously at startup
  assert.equal(cache.lsGet("dashboard:right_now", "A"), null);
});

test("the guard unsubscribes cleanly", () => {
  const { guard } = world();
  const auth = fakeAuth();
  const off = guard.installOfflineCacheGuard(auth);
  assert.equal(auth.listeners, 1);
  off();
  assert.equal(auth.listeners, 0);
});

test("corrupted cache entries are ignored, removed and never throw", () => {
  const { cache, map, dash } = world();
  const key = (scope, u) => `rpai:offline:v1:${scope}:${u}`;
  const bad = [
    "{not json",
    "null",
    "42",
    JSON.stringify({ savedAt: "yesterday", value: card("x") }),
    JSON.stringify({ savedAt: 1, value: null }),
    JSON.stringify({ savedAt: Date.now() }),
    JSON.stringify({ savedAt: Date.now(), value: "just a string" }),
    JSON.stringify({ savedAt: Date.now(), value: { period: 5, schedule: "s", data: {} } }),
    JSON.stringify({ savedAt: Date.now(), value: { period: "p", schedule: "s" } }),
  ];
  for (const raw of bad) {
    map.set(key("dashboard:right_now", "A"), raw);
    assert.doesNotThrow(() => dash.dashboardQuery("right_now", "A", async () => "x"));
    const q = dash.dashboardQuery("right_now", "A", async () => "x");
    assert.equal(q.initialData, undefined, `ignored: ${raw}`);
    assert.equal(map.has(key("dashboard:right_now", "A")), false, `removed: ${raw}`);
  }
  // A good entry still works afterwards.
  cache.lsSet("dashboard:right_now", "A", card("ok"));
  assert.deepEqual(JSON.parse(JSON.stringify(dash.dashboardQuery("right_now", "A", async () => "x").initialData)), { action: "ok" });
});

test("a saved time in the future (clock change) is not trusted", () => {
  const { map, dash } = world();
  map.set("rpai:offline:v1:dashboard:right_now:A", JSON.stringify({ savedAt: Date.now() + 3 * 3600_000, uid: "A", value: card("future") }));
  assert.equal(dash.dashboardQuery("right_now", "A", async () => "x").initialData, undefined);
});

test("the guard is installed once at the app root, and the coach tip is keyed by user", () => {
  assert.match(read("src/routes/__root.tsx"), /installOfflineCacheGuard\(/);
  const tip = read("src/components/CoachTipCard.tsx");
  assert.doesNotMatch(tip, /queryKey: \["ai-coach-tip", context/, "tip cache must not be shared across accounts");
  assert.match(tip, /dashboardQuery(<[^>]+>)?\("coach_tip"/);
});
