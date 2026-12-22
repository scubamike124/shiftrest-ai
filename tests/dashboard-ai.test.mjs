import test from "node:test";
import assert from "node:assert/strict";
import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { loadTs } from "./_load-ts.mjs";

function setup(reactQuery = {}) {
  const storage = new Map();
  const cache = loadTs("src/lib/offline/cache.ts", {
    globals: {
      window: {
        localStorage: {
          getItem: (key) => storage.get(key),
          setItem: (key, value) => storage.set(key, value),
        },
      },
    },
  });
  return loadTs("src/lib/dashboard-ai.ts", {
    modules: { "@tanstack/react-query": reactQuery, "@/lib/offline/cache": cache },
  });
}

test("dashboard shares in-flight work, survives remount and reload, isolates accounts and refreshes explicitly", async () => {
  const { dashboardQuery } = setup();
  const client = new QueryClient();
  let calls = 0;
  const ask = async (id) => id + ++calls;
  for (const intent of ["insights", "tomorrow_preview", "right_now", "daily_review"]) {
    const opts = dashboardQuery(intent, "A", ask);
    const before = calls;
    const [a, b] = await Promise.all([client.fetchQuery(opts), client.fetchQuery(opts)]);
    assert.equal(a, b);
    assert.equal(calls, before + 1);
    client.clear();
    const remount = dashboardQuery(intent, "A", ask);
    assert.equal(await client.fetchQuery(remount), a);
    assert.equal(calls, before + 1);
    assert.equal(dashboardQuery(intent, "B", ask).initialData, undefined);
    assert.equal(dashboardQuery(intent, null, ask).enabled, false);
    const observer = new QueryObserver(client, remount);
    await Promise.all([
      observer.refetch({ cancelRefetch: false }),
      observer.refetch({ cancelRefetch: false }),
    ]);
    assert.equal(calls, before + 2);
    observer.destroy();
    client.clear();
  }
});

test("expiry, day change and failed requests do not create a new fresh result", async () => {
  const { dashboardQuery } = setup();
  const client = new QueryClient();
  const opts = dashboardQuery("right_now", "A", async () => "now");
  await client.fetchQuery(opts);
  assert.equal(
    dashboardQuery("right_now", "A", null, new Date(Date.now() + 16 * 60_000)).initialData,
    undefined,
  );
  let attempts = 0;
  const failed = dashboardQuery("insights", "A", async () => {
    attempts++;
    throw Error("502");
  });
  await assert.rejects(client.fetchQuery(failed), /502/);
  const observer = new QueryObserver(client, failed);
  const stop = observer.subscribe(() => {});
  assert.equal(attempts, 1);
  assert.equal(failed.refetchOnReconnect, false);
  assert.equal(failed.refetchOnWindowFocus, false);
  stop();
  const daily = dashboardQuery("daily_review", "A", async () => "today");
  await client.fetchQuery(daily);
  assert.equal(
    dashboardQuery("daily_review", "A", null, new Date(Date.now() + 86400000)).initialData,
    undefined,
  );
  client.clear();
});

test("initialData, pending snapshots and errors cannot enable paid requests", async () => {
  const { dashboardInputsReady } = setup();
  const client = new QueryClient();
  let resolve;
  const prefs = new QueryObserver(client, {
    queryKey: ["prefs"],
    initialData: { cycleWeeks: 1 },
    queryFn: () =>
      new Promise((done) => {
        resolve = done;
      }),
  });
  const ready = { isSuccess: true, isFetched: true, fetchStatus: "idle" };
  const inputs = [ready, ready, prefs.getCurrentResult(), ready];
  assert.equal(inputs[2].isSuccess, true);
  assert.equal(dashboardInputsReady(...inputs), false);
  const pending = prefs.refetch();
  resolve({ cycleWeeks: 2 });
  inputs[2] = await pending;
  assert.equal(dashboardInputsReady(...inputs), true);
  for (const index of [0, 1, 2, 3]) {
    for (const patch of [
      { isSuccess: false },
      { fetchStatus: "fetching" },
      { fetchStatus: "paused" },
    ]) {
      const copy = inputs.slice();
      copy[index] = { ...ready, ...patch };
      assert.equal(dashboardInputsReady(...copy), false);
    }
  }
  prefs.destroy();
  client.clear();
});

test("material schedule edits invalidate memory and persisted answers, cosmetic changes do not", async () => {
  const { dashboardSchedule, dashboardQuery } = setup();
  const client = new QueryClient();
  const prefs = { cycleWeeks: 1, cycleAnchor: null };
  const a = { day: 1, weekIndex: 0, start: 480, end: 1020 };
  const b = { ...a, day: 2 };
  const original = dashboardSchedule([a, b], prefs);
  const same = dashboardSchedule([b, { ...a, title: "new", notes: "other", id: "new" }], prefs);
  assert.equal(original, same);
  const edited = dashboardSchedule([{ ...a, start: 540 }, b], prefs);
  assert.notEqual(original, edited);
  assert.notEqual(original, dashboardSchedule([a], prefs));
  assert.notEqual(original, dashboardSchedule([a, b], { ...prefs, cycleWeeks: 2 }));
  let calls = 0;
  const now = new Date();
  const opts = (schedule) => dashboardQuery("insights", "A", async () => ++calls, now, schedule);
  assert.equal(await client.fetchQuery(opts(original)), 1);
  assert.equal(await client.fetchQuery(opts(same)), 1);
  assert.equal(opts(edited).initialData, undefined);
  assert.equal(await client.fetchQuery(opts(edited)), 2);
  client.clear();
  assert.equal(opts(original).initialData, undefined);
});

test("a late completion cannot repopulate dashboard storage after sign-out", async () => {
  const { dashboardQuery } = setup();
  const client = new QueryClient();
  let finish;
  const request = new Promise((resolve) => {
    finish = resolve;
  });
  const pending = client.fetchQuery(dashboardQuery("insights", "A", () => request)).catch(() => {});
  await client.cancelQueries();
  client.clear();
  finish("private");
  await request;
  await pending;
  assert.equal(dashboardQuery("insights", "A", null).initialData, undefined);
});

test("dashboard never replays or overwrites the undated cache, even when connectivity drops mid-request", async () => {
  const { dashboardQuery } = setup();
  const nav = { onLine: false };
  let writes = 0;
  let drop = true;
  const { aiRightNow } = loadTs("src/lib/ai-client.ts", {
    globals: { navigator: nav },
    modules: {
      "@/integrations/supabase/client": {
        supabase: {
          auth: {
            getSession: async () => ({ data: { session: { user: { id: "A" } } } }),
          },
        },
      },
      "@/lib/offline/cache": { lsGet: () => ({ value: "yesterday" }), lsSet: () => writes++ },
      "@/lib/ai/consent-client": {
        aiFetchBackground: async () => {
          if (drop) {
            nav.onLine = false;
            throw Error("offline");
          }
          return { ok: true, json: async () => "today" };
        },
      },
      "@/lib/ai/refusal-client": {},
      "@/lib/ai-brief": {},
    },
  });
  const ask = (expectedUserId) => aiRightNow({ expectedUserId });
  assert.equal(await aiRightNow(), "yesterday");
  await assert.rejects(ask("A"), /offline/);
  nav.onLine = true;
  const client = new QueryClient();
  const opts = () => dashboardQuery("right_now", "A", ask);
  await assert.rejects(client.fetchQuery(opts()), /offline/);
  assert.equal(opts().initialData, undefined);
  nav.onLine = true;
  drop = false;
  assert.equal(await client.fetchQuery(opts()), "today");
  assert.equal(writes, 0);
  client.clear();
});

test("offline, loading and failed input reads keep paid requests disabled and offer targeted retry", async () => {
  let enabled,
    requests = 0,
    retries = 0;
  const { dashboardAccess, dashboardQuery, useDashboardCard } = setup({
    useQuery(opts) {
      enabled = opts.enabled;
      return {
        data: opts.initialData,
        refetch: () => requests++,
        isLoading: false,
        isFetching: false,
      };
    },
  });
  const ok = {
    isFetched: true,
    isSuccess: true,
    isError: false,
    fetchStatus: "idle",
    refetch: () => assert.fail("clean input retried"),
  };
  const pending = { ...ok, isFetched: false, fetchStatus: "fetching" };
  const failed = { ...ok, isSuccess: false, isError: true, refetch: () => retries++ };
  const paused = { ...pending, fetchStatus: "paused", refetch: () => retries++ };
  const card = (input, wearable, online = true) =>
    useDashboardCard(
      "insights",
      "A",
      async () => requests++,
      "matching",
      dashboardAccess([ok, ok, input], wearable, online, false),
    );
  assert.equal(card(pending, ok).isLoading, true);
  assert.equal(enabled, false);
  assert.equal(card(ok, pending).isFetching, true);
  assert.equal(enabled, false);
  const broken = card(failed, ok);
  assert.equal(broken.isError, true);
  broken.refresh();
  assert.equal(retries, 1);
  assert.equal(requests, 0);
  const readyCard = card(ok, failed);
  assert.equal(enabled, false);
  assert.equal(requests, 0);
  readyCard.refresh();
  assert.equal(requests, 1);
  const client = new QueryClient();
  await client.fetchQuery(
    dashboardQuery("insights", "A", async () => "saved", new Date(), "matching"),
  );
  client.clear();
  const offline = card(paused, paused, false);
  assert.equal(offline.data, "saved");
  assert.equal(enabled, false);
  offline.refresh();
  assert.equal(retries, 3);
  assert.equal(requests, 1);
});

test("navigation, schedule changes and invalidations cost zero. Concurrent refreshes share one debit", async () => {
  const client = new QueryClient();
  const { dashboardQuery } = setup();
  const costs = { right_now: 1960, daily_review: 1584, insights: 692, tomorrow_preview: 1936 };
  let units = 0;
  const observers = [];
  for (const [intent, cost] of Object.entries(costs)) {
    const opts = dashboardQuery(intent, "A", async () => {
      units += cost;
      return intent;
    }, new Date(), "schedule");
    const observer = new QueryObserver(client, opts);
    observer.subscribe(() => {})();
    observer.subscribe(() => {});
    observers.push(observer);
    for (const other of ["new schedule", "schedule"]) {
      observer.setOptions({ ...opts, queryKey: [...opts.queryKey.slice(0, -1), other] });
    }
  }
  await client.invalidateQueries();
  await client.refetchQueries();
  client.getQueryCache().onFocus();
  client.getQueryCache().onOnline();
  assert.equal(units, 0);
  for (const o of observers) {
    const before = units;
    const [a, b] = await Promise.all([o.refetch({cancelRefetch:false}), o.refetch({cancelRefetch:false})]);
    assert.equal(a.data, b.data);
    assert.equal(units - before, costs[a.data]);
  }
  assert.equal(units, 6172);
  await client.invalidateQueries();
  assert.equal(units, 6172);
  for (const observer of observers) observer.destroy();
  client.clear();
});
