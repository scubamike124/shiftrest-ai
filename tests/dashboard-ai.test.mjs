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

test("expiry and day change keep the saved result as stale (shown with its age) rather than fresh; failed requests do not create one", async () => {
  const { dashboardQuery, dashboardSnapshot } = setup();
  const client = new QueryClient();
  const opts = dashboardQuery("right_now", "A", async () => "now");
  await client.fetchQuery(opts);
  const later = new Date(Date.now() + 16 * 60_000);
  const stale = dashboardQuery("right_now", "A", null, later);
  assert.equal(stale.initialData, "now", "the last result is still shown");
  assert.equal(stale.enabled, false, "but it never triggers a request");
  assert.equal(dashboardSnapshot("right_now", "A", later, "").fresh, false, "and is marked stale");
  assert.equal(dashboardSnapshot("right_now", "A", new Date(), "").fresh, true);
  // After a week the result is no longer worth showing.
  assert.equal(
    dashboardQuery("right_now", "A", null, new Date(Date.now() + 8 * 86400000)).initialData,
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
  assert.equal(dashboardQuery("insights", "A", null).initialData, undefined, "a failure saves nothing");
  stop();
  const daily = dashboardQuery("daily_review", "A", async () => "today");
  await client.fetchQuery(daily);
  const tomorrow = dashboardQuery("daily_review", "A", null, new Date(Date.now() + 86400000));
  assert.equal(tomorrow.initialData, "today");
  assert.equal(dashboardSnapshot("daily_review", "A", new Date(Date.now() + 86400000), "").fresh, false);
  client.clear();
});

test("age wording", () => {
  const { formatUpdatedAgo } = setup();
  const now = Date.parse("2026-12-22T12:00:00Z");
  const ago = (ms) => formatUpdatedAgo(now - ms, now);
  assert.equal(ago(10_000), "Updated just now");
  assert.equal(ago(5 * 60_000), "Updated 5 min ago");
  assert.equal(ago(3 * 3_600_000 + 60_000), "Updated 3 h ago");
  assert.equal(ago(47 * 3_600_000), "Updated 1 d ago");
  assert.equal(ago(-5000), "Updated just now");
});
