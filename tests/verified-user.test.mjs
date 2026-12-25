// The session check of the AI routes: signature and expiry are checked here with the project's
// public key (the real supabase-js getClaims), without a round trip per request.
import assert from "node:assert/strict";
import test from "node:test";
import { createClient } from "@supabase/supabase-js";
import { makeLoader, USER } from "./_ai-route-harness.mjs";

const { verifiedUserId } = makeLoader()("src/lib/api/verified-user.server.ts");
const b64 = (v) => Buffer.from(typeof v === "string" ? v : JSON.stringify(v)).toString("base64url");
const key = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
const other = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
const jwk = { ...(await crypto.subtle.exportKey("jwk", key.publicKey)), kid: "k1", alg: "ES256", use: "sig" };

async function token(claims = {}, signer = key, alg = "ES256") {
  const now = Math.floor(Date.now() / 1000);
  const body = `${b64({ alg, kid: "k1", typ: "JWT" })}.${b64({ sub: USER, role: "authenticated", exp: now + 3600, ...claims })}`;
  const sig = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, signer.privateKey, new TextEncoder().encode(body));
  return `${body}.${Buffer.from(sig).toString("base64url")}`;
}
let n = 0;
function client(userAnswer = 403) {
  const calls = [];
  const supa = createClient(`http://project${++n}.test`, "service", {
    auth: { persistSession: false, autoRefreshToken: false },
    global: {
      fetch: async (url) => {
        const path = new URL(String(url)).pathname;
        calls.push(path);
        if (path.endsWith("/jwks.json")) return Response.json({ keys: [jwk] });
        return userAnswer === 200 ? Response.json({ id: USER }) : Response.json({ msg: "bad" }, { status: userAnswer });
      },
    },
  });
  return { supa, calls };
}

test("a signed token is accepted; the public key is fetched once, the auth server is not asked", async () => {
  const { supa, calls } = client();
  for (let i = 0; i < 3; i++) assert.equal(await verifiedUserId(supa, await token()), USER);
  assert.deepEqual(calls, ["/auth/v1/.well-known/jwks.json"]);
});

test("forged, expired, wrong-role, anonymous-key and malformed tokens are refused", async () => {
  const { supa } = client();
  const good = await token();
  const [h, , s] = good.split(".");
  const changed = `${h}.${b64({ sub: "someone-else", role: "authenticated", exp: 9999999999 })}.${s}`;
  const bad = [
    await token({}, other),
    changed,
    await token({ exp: 1000 }),
    await token({ role: "anon" }),
    await token({ role: "service_role" }),
    await token({ sub: undefined }),
    `${b64({ alg: "none", kid: "k1" })}.${good.split(".")[1]}.`,
    "x.y.z",
    "",
  ];
  for (const t of bad) assert.equal(await verifiedUserId(supa, t).catch(() => null), null, t.slice(0, 40));
});

test("a project that signs with a shared secret is still asked, and its refusal counts", async () => {
  const hs = await token({}, key, "HS256");
  const yes = client(200);
  assert.equal(await verifiedUserId(yes.supa, hs), USER);
  assert.deepEqual(yes.calls, ["/auth/v1/user"]);
  assert.equal(await verifiedUserId(client(403).supa, hs), null);
});
