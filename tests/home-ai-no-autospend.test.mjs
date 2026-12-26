// Owner rule: opening Home (or any page) must never spend AI allowance. Only a
// tap on an explicit Refresh / Generate button may.
//
// This mounts the REAL Home AI cards (AIBriefCard, RightNowCard,
// TomorrowPreviewCard, DailyReviewCard, CoachTipCard, CompanionWhisper,
// PatternAlerts) and the REAL dashboard-ai / ai-client / refusal code. Only the
// edges are stubbed: React hooks (a tiny mount runtime that runs effects at
// mount), the network (counts every call), Supabase and icons. The query layer
// is the real @tanstack/react-query QueryObserver, so what fires on mount here
// fires on mount in the browser.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import ts from "typescript";
import { QueryClient, QueryObserver } from "@tanstack/react-query";

const ROOT = new URL("../", import.meta.url).pathname;
const REAL = new Set([
  "src/lib/dashboard-ai.ts",
  "src/lib/ai-client.ts",
  "src/lib/ai-brief.ts",
  "src/lib/offline/cache.ts",
  "src/lib/ai/refusal.ts",
  "src/lib/ai/refusal-client.ts",
  "src/components/AIBriefCard.tsx",
  "src/components/RightNowCard.tsx",
  "src/components/TomorrowPreviewCard.tsx",
  "src/components/DailyReviewCard.tsx",
  "src/components/CoachTipCard.tsx",
  "src/components/CompanionWhisper.tsx",
  "src/components/PatternAlerts.tsx",
]);

function resolveReal(from, spec) {
  let base;
  if (spec.startsWith("@/")) base = path.join("src", spec.slice(2));
  else if (spec.startsWith(".")) base = path.join(path.dirname(from), spec);
  else return null;
  for (const c of [base + ".ts", base + ".tsx", path.join(base, "index.ts")]) {
    if (fs.existsSync(path.join(ROOT, c))) return c;
  }
  return null;
}

/** Anything not under test: a callable that returns more of itself. */
function inert() {
  const f = function () {
    return inert();
  };
  return new Proxy(f, {
    get: (_t, p) => (p === "__esModule" ? true : p === "then" ? undefined : inert()),
  });
}

// ---- a minimal mount runtime: hook slots per instance, effects run at mount ----
let current = null;
function slot(init) {
  const i = current.i++;
  if (!(i in current.slots)) current.slots[i] = init();
  return current.slots[i];
}
const reactShim = {
  useState: (v) => {
    const s = slot(() => ({ v: typeof v === "function" ? v() : v }));
    return [s.v, (n) => (s.v = typeof n === "function" ? n(s.v) : n)];
  },
  useRef: (v) => slot(() => ({ current: v })),
  useMemo: (fn) => slot(() => ({ v: fn() })).v,
  useCallback: (fn) => fn,
  useEffect: (fn) => {
    const s = slot(() => ({ ran: false }));
    if (!s.ran) {
      s.ran = true;
      current.cleanups.push(fn() ?? (() => {}));
    }
  },
};

const worlds = [];
// Query gc timers (up to 24 h) would keep the process alive.
test.after(() => worlds.forEach((w) => w.client.clear()));

function makeWorld() {
  const calls = [];
  const world = { calls, client: new QueryClient(), toasts: [], respond: null };
  worlds.push(world);
  const storage = new Map();
  world.storage = storage;
  const ls = {
    getItem: (k) => storage.get(k) ?? null,
    setItem: (k, v) => storage.set(k, v),
    removeItem: (k) => storage.delete(k),
  };
  const net = async (url, init) => {
    const body = init?.body ? JSON.parse(init.body) : {};
    calls.push({ url, intent: body.intent });
    if (world.respond) return world.respond(url, body);
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  };
  const reactQuery = {
    useQueryClient: () => world.client,
    useQuery(options) {
      const s = slot(() => {
        const o = new QueryObserver(world.client, options);
        const unsub = o.subscribe(() => {}); // what React does at mount; fetches if enabled
        current.cleanups.push(unsub);
        return { o };
      });
      s.o.setOptions(options);
      const r = s.o.getCurrentResult();
      return { ...r, refetch: (opts) => s.o.refetch(opts) };
    },
  };
  const jsx = (type, props) => ({ type, props: props ?? {} });
  const stubs = {
    react: reactShim,
    "react/jsx-runtime": { jsx, jsxs: jsx, Fragment: "Fragment" },
    "@tanstack/react-query": reactQuery,
    sonner: { toast: Object.assign((m) => world.toasts.push(m), { error: (m) => world.toasts.push(m), success() {}, message: (m) => world.toasts.push(m) }) },
    "@/integrations/supabase/client": {
      supabase: {
        auth: {
          getSession: async () => ({
            data: { session: { access_token: "tok", user: { id: "A" } } },
          }),
        },
        from: () => ({ select: () => ({ eq: () => ({ order: () => ({ order: async () => ({ data: [], error: null }) }) }) }) }),
      },
    },
    "@/lib/ai/consent-client": { aiFetch: net, aiFetchBackground: net },
    "@/lib/native-app": { isNativeApp: () => false },
    "@/lib/ai-feedback": {
      listPatterns: async () => [],
      mutePattern: async () => {},
      deletePattern: async () => {},
      PATTERN_LABELS: {},
    },
  };
  const cache = new Map();
  const globals = {
    window: { localStorage: ls },
    navigator: { onLine: true },
    localStorage: ls,
  };
  function load(rel) {
    if (cache.has(rel)) return cache.get(rel).exports;
    const src = fs.readFileSync(path.join(ROOT, rel), "utf8");
    const js = ts.transpileModule(src, {
      fileName: rel,
      compilerOptions: {
        target: ts.ScriptTarget.ES2022,
        module: ts.ModuleKind.CommonJS,
        jsx: ts.JsxEmit.ReactJSX,
      },
    }).outputText;
    const module = { exports: {} };
    cache.set(rel, module);
    const req = (spec) => {
      if (spec in stubs) return stubs[spec];
      const r = resolveReal(rel, spec);
      if (r && REAL.has(r)) return load(r);
      return inert();
    };
    const names = Object.keys(globals);
    vm.compileFunction(js, ["module", "exports", "require", ...names])(
      module,
      module.exports,
      req,
      ...names.map((n) => globals[n]),
    );
    return module.exports;
  }
  world.load = load;
  return world;
}

function mount(Component, props) {
  const inst = { slots: {}, cleanups: [], i: 0, tree: null };
  const render = (next) => {
    current = inst;
    inst.i = 0;
    try {
      inst.tree = Component(next ?? props);
    } finally {
      current = null;
    }
    return inst.tree;
  };
  render();
  return { render, inst, unmount: () => inst.cleanups.forEach((c) => c()) };
}

const walk = (n, fn) => {
  if (n == null || typeof n === "boolean") return;
  if (Array.isArray(n)) return n.forEach((c) => walk(c, fn));
  fn(n);
  if (typeof n === "object" && n.props) walk(n.props.children, fn);
};
const textOf = (tree) => {
  const out = [];
  walk(tree, (n) => typeof n === "string" && out.push(n));
  return out.join("");
};
function buttons(tree) {
  const out = [];
  walk(tree, (n) => n.type === "button" && out.push(n.props));
  return out;
}
const refreshButton = (tree) =>
  buttons(tree).find((b) => /refresh/i.test(b["aria-label"] ?? ""));
const settle = (ms = 30) => new Promise((r) => setTimeout(r, ms));
const readyAccess = { ready: true, error: null, retry() {} };

const CARDS = [
  { name: "AIBriefCard", intent: undefined, url: "/api/insights" },
  { name: "RightNowCard", intent: "right_now", url: "/api/ai" },
  { name: "TomorrowPreviewCard", intent: "tomorrow_preview", url: "/api/ai" },
  { name: "DailyReviewCard", intent: "daily_review", url: "/api/ai" },
  { name: "CoachTipCard", intent: "coach_tip", url: "/api/ai" },
];

function cardProps(name) {
  const base = { userId: "A", scheduleKey: "k", access: readyAccess, signedIn: true, context: "ctx" };
  if (name === "AIBriefCard") {
    return {
      ...base,
      hasSession: true,
      insights: {
        contextString: "ctx",
        fatigueToday: { band: "low", score: 10 },
        recoveryScore: 80,
        recoveryBand: "good",
        fatigueForecast: [],
        fatigueHorizon: [],
        sleepDebtHours: 0,
        hrvTrend: null,
      },
    };
  }
  if (name === "CoachTipCard") return { signedIn: true, userId: "A", context: "ctx" };
  return base;
}

function mountHome(world, access = readyAccess) {
  const mounted = [];
  for (const c of CARDS) {
    const mod = world.load(`src/components/${c.name}.tsx`);
    mounted.push({ ...c, view: mount(mod[c.name], { ...cardProps(c.name), access }) });
  }
  const whisper = world.load("src/components/CompanionWhisper.tsx").CompanionWhisper;
  mounted.push({
    name: "CompanionWhisper",
    view: mount(whisper, { insights: null, signedIn: true, context: "ctx" }),
  });
  const alerts = world.load("src/components/PatternAlerts.tsx").PatternAlerts;
  mounted.push({
    name: "PatternAlerts",
    view: mount(alerts, { signedIn: true, context: "ctx", enabled: true }),
  });
  return mounted;
}

test("a signed-in plain account opening Home with no taps makes 0 AI calls", async () => {
  const world = makeWorld();
  // Inputs still loading at first paint, then ready: the usual Home sequence.
  const notReady = { ready: false, error: null, retry() {} };
  const home = mountHome(world, notReady);
  await settle();
  for (const m of home) m.view.render({ ...cardProps(m.name), access: readyAccess });
  await settle();
  // Remount (navigate away and back), focus, reconnect and invalidation.
  world.client.getQueryCache().onFocus();
  world.client.getQueryCache().onOnline();
  await world.client.invalidateQueries();
  await world.client.refetchQueries();
  for (const m of home) m.view.unmount();
  const again = mountHome(world);
  await settle();
  assert.deepEqual(
    world.calls,
    [],
    `Home spent allowance without a tap: ${world.calls.map((c) => c.intent ?? c.url).join(", ")}`,
  );
  // Each card says what the tap does instead of showing a bare spinner.
  for (const m of again.filter((x) => x.name !== "CompanionWhisper" && x.name !== "PatternAlerts")) {
    assert.match(textOf(m.view.render()), /Tap refresh/i, `${m.name} should invite a tap`);
  }
});

test("each explicit Refresh makes exactly one call, even on a double tap", async () => {
  for (const c of CARDS) {
    const world = makeWorld();
    const mod = world.load(`src/components/${c.name}.tsx`);
    const card = mount(mod[c.name], cardProps(c.name));
    await settle();
    assert.equal(world.calls.length, 0, `${c.name} fetched on mount`);
    const btn = refreshButton(card.render());
    assert.ok(btn, `${c.name} has a refresh button`);
    btn.onClick();
    btn.onClick();
    await settle();
    assert.equal(world.calls.length, 1, `${c.name} refresh`);
    assert.equal(world.calls[0].url, c.url);
    if (c.intent && c.intent !== "coach_tip") assert.equal(world.calls[0].intent, c.intent);
    await settle();
    assert.equal(world.calls.length, 1, `${c.name} did not repeat on its own`);
  }
});

test("a 429 daily_limit on Refresh shows the allowance message once and is never retried", async () => {
  for (const c of CARDS) {
    const world = makeWorld();
    world.respond = () =>
      new Response(JSON.stringify({ error: "Daily AI limit reached", code: "daily_limit" }), {
        status: 429,
        headers: { "Content-Type": "application/json" },
      });
    const mod = world.load(`src/components/${c.name}.tsx`);
    const card = mount(mod[c.name], cardProps(c.name));
    refreshButton(card.render()).onClick();
    await settle();
    await settle(60);
    assert.equal(world.calls.length, 1, `${c.name} retried after a daily_limit`);
    const text = textOf(card.render());
    assert.equal(
      text.split("used your AI allowance").length - 1,
      1,
      `${c.name} should show the allowance message exactly once, got: ${text}`,
    );
    assert.doesNotMatch(text, /Daily AI limit reached/);
  }
});

test("a rejected request that is not the allowance does not retry either", async () => {
  const world = makeWorld();
  world.respond = () =>
    new Response(JSON.stringify({ code: "ai_provider_unavailable" }), { status: 503 });
  const mod = world.load("src/components/RightNowCard.tsx");
  const card = mount(mod.RightNowCard, cardProps("RightNowCard"));
  refreshButton(card.render()).onClick();
  await settle(80);
  assert.equal(world.calls.length, 1);
});

test("an allowance rejection never starts speech on any voice or chat surface", () => {
  const read = (f) => fs.readFileSync(path.join(ROOT, f), "utf8");
  const speaking = /\b(speak|speakQueued|speakIfEnabled|beginSpeakTurn|tts\.speak|playTts)\s*\(/;
  const surfaces = [
    ["src/routes/companion.tsx", /if \(!resp\.ok \|\| !resp\.body\) \{[\s\S]*?\n {6}\}\n/g],
    ["src/routes/coach.tsx", /if \(!resp\.ok \|\| !resp\.body\) \{[\s\S]*?\n {6}\}\n/g],
    ["src/routes/pilot.tsx", /if \(!resp\.ok \|\| !resp\.body\) \{[\s\S]*?\n\s+return;\n\s*\}/g],
    ["src/routes/companion.tsx", /if \(!res\.ok\) \{\s*const refusal[\s\S]*?failed\(\);\s*return;\s*\}/g],
    ["src/components/VoicePlayer.tsx", /if \(!briefRes\.ok[\s\S]*?return;\s*\}/g],
    ["src/lib/voice/useTtsPlayer.ts", /if \(!briefRes\.ok[\s\S]*?return;\s*\}/g],
  ];
  for (const [file, re] of surfaces) {
    const blocks = read(file).match(re) ?? [];
    assert.ok(blocks.length > 0, `${file}: rejection block not found (update this guard)`);
    for (const b of blocks) assert.doesNotMatch(b, speaking, `${file} speaks on a rejection`);
  }
});

test("no other page fetches an AI route on mount: every call site is user-triggered", () => {
  // Every client file that can reach a paid route, and how it is triggered. A new file
  // here must be reviewed: add it with its trigger, never with an on-mount effect.
  const allowed = {
    "src/lib/ai-client.ts": "helper: only called by the cards/handlers below",
    "src/lib/dashboard-ai.ts": "cards: enabled:false, Refresh only",
    "src/components/AIBriefCard.tsx": "Refresh only",
    "src/components/CoachTipCard.tsx": "Refresh only",
    "src/components/RightNowCard.tsx": "Refresh only",
    "src/components/TomorrowPreviewCard.tsx": "Refresh only",
    "src/components/DailyReviewCard.tsx": "Refresh only",
    "src/components/PatternAlerts.tsx": "'Why this matters' button",
    "src/components/CompanionWhisper.tsx": "'Adjust tomorrow's plan' button",
    "src/components/VoicePlayer.tsx": "'Voice briefing' button",
    "src/components/voice/VoiceSettings.tsx": "voice preview button",
    "src/components/sleep/VoiceCommandButton.tsx": "mic tap",
    "src/lib/voice/useTtsPlayer.ts": "play button",
    "src/lib/companion/speak.ts": "spoken reply, alarm, or first tap on Companion",
    "src/lib/companion/tts-fetch.ts": "called by speak.ts",
    "src/routes/companion.tsx": "send / mic tap / first tap greeting",
    "src/routes/coach.tsx": "send button",
    "src/routes/pilot.tsx": "mic tap / send",
    "src/lib/live/useLiveVoice.ts": "mic tap (testers)",
    "src/components/companion/LiveCompanion.tsx": "send / first tap greeting (testers)",
    "src/routes/swap.tsx": "'Analyze' button",
    "src/routes/lab.avatar-poc.simli.tsx": "lab page, button",
    "src/routes/_authenticated/lab.pilot-realtime.tsx": "voice check (testers), button",
  };
  const found = [];
  const walkDir = (d) => {
    for (const e of fs.readdirSync(path.join(ROOT, d), { withFileTypes: true })) {
      const rel = path.join(d, e.name);
      if (e.isDirectory()) {
        if (rel === "src/routes/api" || rel === "src/lib/ai") continue; // servers and shared helpers
        walkDir(rel);
      } else if (/\.(ts|tsx)$/.test(e.name)) {
        const s = fs
          .readFileSync(path.join(ROOT, rel), "utf8")
          .replace(/\/\*[\s\S]*?\*\//g, "")
          .replace(/^\s*\/\/.*$/gm, "");
        if (
          /aiFetch(Background)?\(|\bfetch\(\s*["'`]\/api\/(ai|insights|brief|swap|stt|tts)/.test(s) ||
          /^import (?!type)[^;]*from "@\/lib\/ai-client"/m.test(s)
        )
          found.push(rel);
      }
    }
  };
  walkDir("src");
  const unknown = found.filter((f) => !(f in allowed));
  assert.deepEqual(unknown, [], "new AI call site: confirm it needs a user gesture, then list it");
  // No card may re-enable an automatic fetch.
  const read = (f) => fs.readFileSync(path.join(ROOT, f), "utf8");
  assert.match(read("src/lib/dashboard-ai.ts"), /enabled: false,\s*\n\s*refetchOnMount: false/);
  assert.match(read("src/components/CoachTipCard.tsx"), /dashboardQuery(<[^>]+>)?\("coach_tip"/); // enabled: false lives in dashboardQuery
  assert.doesNotMatch(read("src/lib/dashboard-ai.ts"), /enabled: !!userId|options\.enabled && access\.ready/);
});

// ---- the dashboard keeps its convenience: last result per card, shown with its age ----

const HOUR = 3_600_000;
const SAMPLE = {
  right_now: { urgency: "soon", action: "Get bright light at 7", why: "w", ignoreCost: "i", ctaLabel: "Go", ctaRoute: "/plan" },
  tomorrow_preview: { headline: "Tomorrow: early start", summary: "s", blocks: [] },
  daily_review: {
    headline: "A solid recovery day",
    metrics: { recoveryTrend: "up" },
    wins: [],
    drains: [],
    tomorrowFocus: "Sleep by 10",
  },
  coach_tip: { tip: "Dim the lights after 9" },
};
const SAMPLE_TEXT = {
  right_now: "Get bright light at 7",
  tomorrow_preview: "Tomorrow: early start",
  daily_review: "A solid recovery day",
  coach_tip: "Dim the lights after 9",
};
function seed(world, intent, userId, data, ageMs, { period = "old-period", schedule = "k" } = {}) {
  world.storage.set(
    `rpai:offline:v1:dashboard:${intent}:${userId}`,
    JSON.stringify({ savedAt: Date.now() - ageMs, uid: userId, value: { period, schedule, data } }),
  );
}
const CACHED = CARDS.filter((c) => c.intent && c.name !== "AIBriefCard");

test("a card with a saved result shows it immediately with its age, and spends nothing", async () => {
  for (const c of CACHED) {
    const world = makeWorld();
    seed(world, c.intent, "A", SAMPLE[c.intent], 3 * HOUR + 60_000);
    const mod = world.load(`src/components/${c.name}.tsx`);
    const card = mount(mod[c.name], cardProps(c.name));
    await settle();
    const text = textOf(card.render());
    assert.ok(text.includes(SAMPLE_TEXT[c.intent]), `${c.name} shows the saved result: ${text}`);
    assert.match(text, /Updated 3 h ago/, `${c.name} shows its age`);
    assert.doesNotMatch(text, /Tap refresh/i);
    assert.equal(world.calls.length, 0, `${c.name} spent allowance to show a saved result`);
    assert.ok(refreshButton(card.render()), `${c.name} keeps its Refresh button`);
  }
});

test("a saved result stays visible after the day or hour changes, labelled with its age, and still costs nothing", async () => {
  const world = makeWorld();
  seed(world, "daily_review", "A", SAMPLE.daily_review, 30 * HOUR);
  const mod = world.load("src/components/DailyReviewCard.tsx");
  const card = mount(mod.DailyReviewCard, cardProps("DailyReviewCard"));
  await settle();
  const shownText = textOf(card.render());
  assert.match(shownText, /Updated 1 d ago/);
  assert.ok(shownText.includes(SAMPLE_TEXT.daily_review));
  world.client.getQueryCache().onFocus();
  await settle();
  assert.equal(world.calls.length, 0);
});

test("when the schedule changed since the saved result, the card says so instead of passing it off as current", async () => {
  const world = makeWorld();
  seed(world, "right_now", "A", SAMPLE.right_now, 2 * HOUR, { schedule: "a-different-schedule" });
  const card = mount(world.load("src/components/RightNowCard.tsx").RightNowCard, cardProps("RightNowCard"));
  await settle();
  const text = textOf(card.render());
  assert.match(text, /Updated 2 h ago/);
  assert.match(text, /schedule changed/i);
  const same = makeWorld();
  seed(same, "right_now", "A", SAMPLE.right_now, 2 * HOUR, { schedule: "k" });
  const card2 = mount(same.load("src/components/RightNowCard.tsx").RightNowCard, cardProps("RightNowCard"));
  assert.doesNotMatch(textOf(card2.render()), /schedule changed/i);
});

test("another account's saved results are never shown", async () => {
  for (const c of CACHED) {
    const world = makeWorld();
    seed(world, c.intent, "A", SAMPLE[c.intent], HOUR);
    const mod = world.load(`src/components/${c.name}.tsx`);
    const props = { ...cardProps(c.name), userId: "B" };
    const card = mount(mod[c.name], props);
    await settle();
    const text = textOf(card.render());
    assert.ok(!text.includes(SAMPLE_TEXT[c.intent]), `${c.name} showed A's result to B`);
    assert.match(text, /Tap refresh/i);
    assert.equal(world.calls.length, 0);
  }
});

test("a successful Refresh saves the new result under the signed-in user and shows 'Updated just now'", async () => {
  const world = makeWorld();
  world.respond = () =>
    new Response(JSON.stringify({ ...SAMPLE.tomorrow_preview, headline: "Fresh headline" }), { status: 200 });
  const card = mount(world.load("src/components/TomorrowPreviewCard.tsx").TomorrowPreviewCard, cardProps("TomorrowPreviewCard"));
  refreshButton(card.render()).onClick();
  await settle(60);
  const text = textOf(card.render());
  assert.ok(text.includes("Fresh headline"));
  assert.match(text, /Updated just now/);
  assert.ok(world.storage.has("rpai:offline:v1:dashboard:tomorrow_preview:A"));
  assert.equal(world.calls.length, 1);
});

test("a refused Refresh keeps the previous result on screen (the allowance message is shown too)", async () => {
  const world = makeWorld();
  seed(world, "right_now", "A", SAMPLE.right_now, 5 * HOUR);
  world.respond = () =>
    new Response(JSON.stringify({ code: "daily_limit" }), { status: 429, headers: { "Content-Type": "application/json" } });
  const card = mount(world.load("src/components/RightNowCard.tsx").RightNowCard, cardProps("RightNowCard"));
  refreshButton(card.render()).onClick();
  await settle(60);
  const text = textOf(card.render());
  assert.ok(text.includes(SAMPLE_TEXT.right_now), "previous plan is not thrown away");
  assert.match(text, /Updated 5 h ago/);
  assert.equal(text.split("used your AI allowance").length - 1, 1, "and it says why Refresh did nothing: " + text);
});

test("the brief card shows its age too", () => {
  const src = fs.readFileSync(path.join(ROOT, "src/components/AIBriefCard.tsx"), "utf8");
  assert.match(src, /updatedText/);
});

test("optional automatic daily generation was deliberately not added", () => {
  const read = (f) => fs.readFileSync(path.join(ROOT, f), "utf8");
  assert.doesNotMatch(read("src/lib/dashboard-ai.ts"), /autoRefresh|AUTO_REFRESH|once per (local )?day/i);
  assert.match(read("src/lib/dashboard-ai.ts"), /enabled: false/);
});
