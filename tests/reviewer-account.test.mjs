// The App Review sign-in White Glove asks for: docs/reviewer-account.md. The database part is reviewer-account-sql.test.mjs.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { beforeEach, describe, test } from "node:test";
import { loadTs } from "./_load-ts.mjs";

const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
const address = loadTs("src/lib/review-address.ts");
const ID = "EXAMPLE-invented-request-id_0123456789abcde";
let w, lines, clock;

const createClient = () => ({
  auth: {
    signInWithPassword: async ({ email, password }) => {
      const u = w.users.find((x) => x.email === email);
      w.steps.push(`sign-in ${email}`);
      return u && u.password === password && !w.signInFails
        ? { data: { user: { id: u.id }, session: { access_token: `token-${u.id}` } }, error: null }
        : { data: { user: null, session: null }, error: { status: 400 } };
    },
  },
});
const supabaseAdmin = {
  rpc: async (name, args) => {
    if (name === "rate_limit_hit") {
      if (w.limitsFail) return { data: null, error: { message: "down" } };
      const key = `${args._bucket_key} ${args._window_start}`;
      const n = (w.hits.get(key) ?? 0) + args._increment;
      w.hits.set(key, n);
      return { data: n, error: null };
    }
    assert.equal(name, "reviewer_account_reset");
    w.steps.push(`reset ${args._email}`);
    if (w.resetFails) return { data: null, error: { code: "42P01", message: "missing" } };
    clock += w.slow;
    return { data: w.users.find((u) => u.email === args._email)?.id ?? null, error: null };
  },
  auth: {
    admin: {
      createUser: async ({ email, password, email_confirm }) => {
        assert.equal(email_confirm, true, "the address counts as confirmed");
        const user = { id: `id-${w.users.length}`, email, password };
        w.users.push(user);
        return { data: { user: { id: user.id } }, error: null };
      },
      updateUserById: async (id, patch) => {
        w.steps.push("password");
        if (w.passwordFails) return { error: { status: 500, message: patch.password } };
        w.users.find((u) => u.id === id).password = patch.password;
        return { error: null };
      },
      signOut: async (token, scope) => (w.steps.push(`${scope} ${token}`), { error: null }),
    },
  },
};
class FakeDate extends Date {
  constructor(...a) {
    a.length ? super(...a) : super(clock);
  }
  static now() {
    return clock;
  }
}
const site = loadTs("src/lib/reviewer-account.server.ts", {
  modules: {
    "@supabase/supabase-js": { createClient },
    "./review-address": address,
    "@/integrations/supabase/client.server": { supabaseAdmin },
  },
  globals: {
    Date: FakeDate,
    process: {
      env: { SUPABASE_URL: "https://db.example.test", SUPABASE_PUBLISHABLE_KEY: "public" },
    },
    console: { log: (...m) => lines.push(m.join(" ")), error: (...m) => lines.push(m.join(" ")) },
    fetch: async (url, init) => {
      w.asked.push([url, init]);
      return w.hq();
    },
  },
});
const body = (over = {}) => ({
  v: 1,
  bundleId: "com.restpilotai.app",
  requestId: ID,
  at: new Date(clock).toISOString(),
  ...over,
});
const post = (b = body(), headers = {}) =>
  site.handleReviewerAccount(
    new Request("https://restpilotai.com/api/public/reviewer-account", {
      method: "POST",
      body: typeof b === "string" ? b : JSON.stringify(b),
      headers,
    }),
  );
const refused = async (res, status, code) => {
  assert.equal(res.status, status);
  assert.deepEqual(await res.json(), { v: 1, ok: false, code });
  assert.deepEqual(w.steps, [], "nothing was changed");
};

beforeEach(() => {
  clock = Date.parse("2026-12-25T18:00:00Z");
  lines = [];
  w = {
    users: [],
    hits: new Map(),
    steps: [],
    asked: [],
    slow: 0,
    hq: () => Response.json({ ok: true }),
  };
});

describe("the App Review sign-in", () => {
  test("a request HQ confirms: both accounts, one new password, the exact answer HQ reads", async () => {
    const res = await post();
    const got = await res.json();
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("cache-control"), "no-store");
    assert.deepEqual(Object.keys(got), ["v", "ok", "email", "password", "items"]);
    assert.equal(got.email, "app-review@amberoneai.com");
    assert.equal(got.items, 5);
    assert.match(got.password, /^[A-HJ-NP-Za-km-z2-9]{24}$/);
    assert.deepEqual(
      w.users.map((u) => [u.email, u.password]),
      [
        ["app-review-after@amberoneai.com", got.password],
        ["app-review@amberoneai.com", got.password],
      ],
    );
    assert.ok(
      w.steps.lastIndexOf("reset app-review@amberoneai.com") < w.steps.indexOf("password"),
      "the password comes last",
    );
    assert.equal(w.steps.filter((s) => s.startsWith("global ")).length, 2, "older sessions end");
    assert.ok(
      !lines.join("\n").includes(got.password) && !lines.join("\n").includes(ID),
      "no secret in the log",
    );
    const [[url, init]] = w.asked;
    assert.equal(url, "https://hq.amberoneai.com/api/testflight-upload/runner/reviewer-request");
    assert.equal(init.redirect, "manual");
    assert.deepEqual(JSON.parse(init.body), {
      v: 1,
      bundleId: "com.restpilotai.app",
      requestId: ID,
    });
  });
  test("the next request gives another password, for the same accounts", async () => {
    const one = await (await post()).json();
    clock += 61_000;
    const two = await (await post(body({ requestId: `${ID}2` }))).json();
    assert.equal(w.users.length, 2);
    assert.match(two.password, /^\w{24}$/);
    assert.notEqual(one.password, two.password);
  });
  test("malformed, another app, too old or too long: refused before HQ is asked", async () => {
    for (const b of [
      "{",
      "[]",
      body({ v: 2 }),
      body({ requestId: "short" }),
      body({ at: "x" }),
      "x".repeat(1001),
    ])
      await refused(await post(b), 400, "bad_request");
    await refused(await post(body({ bundleId: "com.evil" })), 400, "wrong_app");
    await refused(await post(body({ at: new Date(clock - 301_000).toISOString() })), 400, "stale");
    assert.equal(w.asked.length, 0);
  });
  test("HQ's no, an unclear answer and no answer change nothing", async () => {
    const cases = [
      [() => Response.json({ ok: false }), 401, "refused"],
      [() => Response.json({ ok: "true" }), 503, "hq_unreachable"],
      [() => Response.json({ ok: true }, { status: 201 }), 503, "hq_unreachable"],
      [() => Response.json({ ok: false }, { status: 500 }), 503, "hq_unreachable"],
      [
        () => {
          throw new TypeError("network");
        },
        503,
        "hq_unreachable",
      ],
    ];
    for (const [i, [hq, status, code]] of cases.entries()) {
      w.hq = hq;
      await refused(
        await post(body({ requestId: `${ID}${i}` }), { "cf-connecting-ip": `203.0.113.${i}` }),
        status,
        code,
      );
    }
  });
  test("a request id works once, one address gets 5 tries, and limits that cannot be checked refuse", async () => {
    w.hq = () => Response.json({ ok: false });
    await refused(await post(), 401, "refused");
    await refused(await post(), 409, "already_used");
    for (let i = 0; i < 3; i++)
      await refused(await post(body({ requestId: `${ID}${i}` })), 401, "refused");
    await refused(await post(body({ requestId: `${ID}9` })), 429, "rate_limited");
    w.limitsFail = true;
    await refused(
      await post(body({ requestId: `${ID}8` }), { "cf-connecting-ip": "198.51.100.1" }),
      503,
      "unavailable",
    );
  });
  test("a second genuine request within the minute waits", async () => {
    await post();
    w.steps = [];
    await refused(await post(body({ requestId: `${ID}2` })), 429, "busy");
  });
  test("failures: the password Apple holds stays unless the last step was reached, and none is ever logged", async () => {
    await post();
    const held = w.users.map((u) => u.password).join();
    const again = async (n, over) => {
      clock += 700_000;
      Object.assign(
        w,
        { resetFails: false, passwordFails: false, signInFails: false, slow: 0 },
        over,
      );
      const res = await post(body({ requestId: `${ID}${n}` }));
      return [res.status, (await res.json()).code];
    };
    assert.deepEqual(await again(1, { resetFails: true }), [500, "account_failed"]);
    assert.deepEqual(await again(2, { slow: 8_000 }), [503, "too_slow"]);
    assert.deepEqual(await again(3, { passwordFails: true }), [500, "password_failed"]);
    assert.equal(w.users.map((u) => u.password).join(), held);
    assert.deepEqual(await again(4, { signInFails: true }), [500, "sign_in_failed"]);
    for (const u of w.users) assert.ok(!lines.join("\n").includes(u.password));
    assert.ok(!/[A-Za-z0-9]{24}/.test(lines.join("\n")), "nothing that could be a password");
  });
});

test("the site never emails a review account, and the database names the same two addresses", () => {
  const { isReviewAddress, REVIEWER_EMAIL, REVIEWER_AFTER_EMAIL } = address;
  assert.ok(
    isReviewAddress(" App-Review@AmberOneAI.com ") &&
      isReviewAddress(undefined, REVIEWER_AFTER_EMAIL),
  );
  assert.ok(!isReviewAddress("someone@example.test", null, undefined));
  const hook = read("src/routes/lovable/email/auth/webhook.ts");
  const guard = hook.indexOf("if (isReviewAddress(data.email, data.old_email, data.new_email))");
  assert.ok(
    guard > hook.indexOf("verifyWebhookRequest({") && guard < hook.indexOf('rpc("enqueue_email"'),
  );
  const send = read("src/lib/email/send.server.ts");
  const skip = send.indexOf("if (isReviewAddress(effectiveRecipient))");
  assert.ok(skip > 0 && skip < send.indexOf("rpc('enqueue_email'"));
  assert.ok(
    read("docs/storekit/2026-12-25-reviewer-account.sql").includes(
      `('${REVIEWER_EMAIL}', '${REVIEWER_AFTER_EMAIL}')`,
    ),
  );
});
