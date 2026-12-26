// What customers are told about talking is what they have: "live voice" is offered only when it is switched on.
import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import test from "node:test";
import { fakeDb, GRANTED, makeLoader, read, ROOT, USER } from "./_ai-route-harness.mjs";

const { LIVE_VOICE_OPEN } = makeLoader()("src/lib/live/live-access.server.ts");
const copy = makeLoader()("src/lib/entitlements/access-copy.ts");
// These say where a voice goes. They name the live conversation exactly while customers have it.
const DISCLOSURES = [
  "src/routes/legal.privacy.tsx",
  "src/routes/legal.third-parties.tsx",
  "src/lib/ai/consent.ts",
];
const files = (dir) =>
  readdirSync(new URL(`${dir}/`, ROOT), { withFileTypes: true }).flatMap((e) =>
    e.isDirectory()
      ? files(`${dir}/${e.name}`)
      : /\.tsx?$/.test(e.name)
        ? [`${dir}/${e.name}`]
        : [],
  );
const text = (f) => read(f).replace(/\/\*[\s\S]*?\*\/|(^|[^:])\/\/[^\n]*/g, "$1");

test("the words of the offer follow the switch, and every plan page takes them from one place", () => {
  assert.equal(/live voice/i.test(copy.VOICE_OFFER), LIVE_VOICE_OPEN);
  assert.equal(copy.VOICE_OFFER_TITLE.toLowerCase(), copy.VOICE_OFFER);
  for (const sells of [true, false])
    for (const reason of ["ended", "not_started", "used_before"])
      assert.equal(
        /live voice/i.test(JSON.stringify(copy.noAccessCopy(reason, sells))),
        LIVE_VOICE_OPEN,
      );
  for (const f of [
    "src/routes/index.tsx",
    "src/routes/pricing.tsx",
    "src/routes/paywall.tsx",
    "src/routes/legal.subscription.tsx",
    "src/components/subscription/NativeSubscription.tsx",
  ])
    assert.match(text(f), /VOICE_OFFER/, f);
});

test("no other text for customers says live voice", () => {
  const found = ["src/routes", "src/components", "src/lib"]
    .flatMap(files)
    .filter(
      (f) =>
        !/^src\/(routes\/(api|_authenticated|lab)|lib\/(live|realtime)\/|routeTree)/.test(f) &&
        !DISCLOSURES.includes(f),
    )
    .filter(
      (f) =>
        /live voice/i.test(text(f)) &&
        !(LIVE_VOICE_OPEN && f === "src/lib/entitlements/access-copy.ts"),
    );
  assert.deepEqual(found, []);
});

test("permission screen, privacy policy and processors name the live conversation only while customers have it", () => {
  for (const f of DISCLOSURES) assert.equal(/live\s+voice/i.test(text(f)), LIVE_VOICE_OPEN, f);
});

test("on the app's plan screen the cookie button does not cover Manage subscription", () => {
  const src = read("src/components/legal/CookieBanner.tsx");
  const pill = src.slice(src.indexOf('if (mode === "pill") {'));
  assert.match(
    pill,
    /^if \(mode === "pill"\) \{\s*\/\/[^\n]*\n\s*if \(isNativeApp\(\) && \/\^\\\/\(paywall\|pricing\)\\\/\?\$\/\.test\(path\)\) return null;/,
  );
});

test("the old live voice opens for testers and admins only, even when its setting is on", async () => {
  const calls = [];
  const mint = (tester) => {
    const builder = {
      middleware: () => builder,
      inputValidator: () => builder,
      handler: (fn) => fn,
    };
    const admin = fakeDb({ consent: GRANTED });
    return makeLoader(
      {
        "@tanstack/react-start": { createServerFn: () => builder },
        "@tanstack/react-start/server": { getRequest: () => new Request("https://x.test") },
        "@/integrations/supabase/auth-middleware": { requireSupabaseAuth: {} },
        "@/integrations/supabase/client.server": { supabaseAdmin: admin },
        "@supabase/supabase-js": { createClient: () => admin },
        "@/lib/ai/consent.server": { assertAIConsent: async () => {} },
        "@/lib/api/lab-gate.server": {
          requireLabAccess: async () => (tester ? null : new Response(null, { status: 403 })),
        },
        "@/lib/api/ratelimit.server": {
          RATE_LIMITS: {},
          enforceRateLimit: async () => (
            calls.push("past the gate"),
            new Response(null, { status: 429 })
          ),
        },
      },
      {
        Response,
        Request,
        setTimeout,
        clearTimeout,
        console: { error() {}, warn() {} },
        process: { env: { REALTIME_VOICE_ENABLED: "1", OPENAI_API_KEY: "example" } },
      },
    )("src/lib/realtime/openai.functions.ts").mintRealtimeSession({
      data: {},
      context: { userId: USER },
    });
  };
  await assert.rejects(mint(false), /voice_disabled/);
  assert.deepEqual(calls, []);
  await assert.rejects(mint(true), /rate_limited/);
  assert.deepEqual(calls, ["past the gate"]);
});

test("the Companion always shows the way to crisis help, whoever is signed in and whatever was understood", () => {
  for (const f of ["src/routes/companion.tsx", "src/components/companion/LiveCompanion.tsx"])
    assert.match(
      read(f),
      /<\/form>\s*<\/div>\s*\{\/\*[^*]*\*\/\}\s*<p [^>]*>\s*<Link to="\/safety" hash="emergency"/,
      f,
    );
  assert.match(read("src/routes/safety.tsx"), /id="emergency"[\s\S]{0,900}988/);
});

test("a crisis only the server has recognised: the page stays at the help card, too", () => {
  for (const f of ["src/routes/companion.tsx", "src/components/companion/LiveCompanion.tsx"])
    assert.match(
      read(f),
      /get\("x-crisis-support"\) === "1"\) \{\s*followRef\.current = false;[^\n]*\s*setCrisisCard\(true\);\s*\}/,
      f,
    );
});

test("documents whose meaning changed carry one publishing date, set in one line, and are accepted in that version", () => {
  const { LEGAL_DOCS, LEGAL_REVISED, LEGAL_EFFECTIVE } = makeLoader()("src/lib/legal/meta.ts");
  const revised = LEGAL_DOCS.filter((d) => d.effective === LEGAL_REVISED).map((d) => d.slug);
  assert.deepEqual([...revised].sort(), [
    "privacy",
    "regional",
    "subscription",
    "terms",
    "third-parties",
  ]);
  assert.ok(
    LEGAL_DOCS.every((d) => d.effective === LEGAL_REVISED || d.effective === LEGAL_EFFECTIVE),
  );
  assert.equal(
    (read("src/lib/legal/meta.ts").match(/"20\d\d-\d\d-\d\d"/g) ?? []).length,
    2,
    "two dates, each written once",
  );
  assert.match(read("src/lib/legal/consent.functions.ts"), /document_version: versionOf\(slug\)/);
});
