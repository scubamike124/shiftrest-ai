// Independent verification lane (22 Dec 2026): every signed-in API route refuses a request with no
// session, an invalid session or a malformed header BEFORE it reads the body, spends budget or calls a
// provider. Real route handlers, real auth-header handling shape; Supabase and providers are stand-ins.
import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import test from "node:test";
import { fakeDb, loadRoute, provider, USER } from "./_ai-route-harness.mjs";

// Mirrors requireUser(): header -> bearer token -> getUser(token) -> 401 on anything else.
function realShapeRequireUser(db) {
  return async (request) => {
    const h = request.headers.get("authorization");
    const unauthorized = (m) => ({ response: new Response(JSON.stringify({ error: m }), { status: 401 }) });
    if (!h) return unauthorized("Missing authorization");
    const token = h.replace(/^Bearer\s+/i, "").trim();
    if (!token) return unauthorized("Missing bearer token");
    const { data, error } = await db.auth.getUser(token);
    return error || !data?.user?.id ? unauthorized("Invalid session") : { userId: USER };
  };
}

const ROUTES = ["ai", "stt", "tts", "tts-elevenlabs", "brief", "insights", "swap"];
const BAD_HEADERS = [undefined, "", "Bearer", "Bearer ", "Bearer expired-token", "Basic dXNlcjpwYXNz", "bearer\tx"];

for (const route of ROUTES) {
  test(`/api/${route}: no valid session -> 401, no provider call, no budget or log write`, async () => {
    for (const auth of BAD_HEADERS) {
      const db = fakeDb();
      const spy = provider();
      const h = loadRoute(route, { db, spy, stubs: { "@/lib/api/auth.server": { requireUser: realShapeRequireUser(db) } } });
      const headers = { "content-type": "application/json", ...(auth === undefined ? {} : { authorization: auth }) };
      const body = JSON.stringify({ intent: "coach", messages: [{ role: "user", content: "How do I nap before a night shift?" }] });
      const res = await h.post({ request: new Request(`https://restpilotai.com/api/${route}`, { method: "POST", headers, body }) });
      assert.equal(res.status, 401, `${route} with ${JSON.stringify(auth)} -> ${res.status}`);
      assert.deepEqual(spy.calls, [], `${route}: provider must not be called`);
      assert.deepEqual(db.aiLog, [], `${route}: nothing is debited or logged`);
      assert.ok(!db.rpcCalls.some((n) => /ai_budget/.test(n)), `${route}: no budget hold taken`);
    }
  });
}

test("/api/storekit: 404 until Apple verification is configured, then 401 without a session (never reconciles)", async () => {
  const db = fakeDb();
  const spy = provider();
  const off = loadRoute("storekit", { db, spy, stubs: { "node:buffer": { Buffer }, "@/lib/api/auth.server": { requireUser: realShapeRequireUser(db) } } });
  const req = (auth) =>
    new Request("https://restpilotai.com/api/storekit", {
      method: "POST",
      headers: { "content-type": "application/json", ...(auth ? { authorization: auth } : {}) },
      body: JSON.stringify({ transaction: "x.y.z" }),
    });
  assert.equal((await off.post({ request: req("Bearer user-token") })).status, 404, "unconfigured server answers 404 even for a user");
  const on = loadRoute("storekit", {
    db,
    spy,
    env: {
      IAP_ENABLED: "true", IAP_PROVIDER: "storekit2", APPLE_STORE_ENVIRONMENT: "Sandbox",
      APPLE_STORE_GROUP_ID: "123", APPLE_STORE_ISSUER_ID: "i", APPLE_STORE_KEY_ID: "k",
      APPLE_STORE_PRIVATE_KEY: "p", APPLE_STORE_ROOTS_BASE64: "r",
    },
    stubs: { "node:buffer": { Buffer }, "@/lib/api/auth.server": { requireUser: realShapeRequireUser(db) } },
  });
  for (const a of [undefined, "Bearer nope", "Bearer"]) assert.equal((await on.post({ request: req(a) })).status, 401, String(a));
  assert.deepEqual(spy.calls, []);
  assert.deepEqual(db.rpcCalls.filter((n) => /apple/.test(n)), [], "no entitlement write without a session");
});
