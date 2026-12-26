// Stand-ins for the live voice tests: a voice service with a clock of its own, and a database.
import { GRANTED, makeLoader, USER } from "./_ai-route-harness.mjs";
export { GRANTED, makeLoader, USER };

const turn = () => new Promise((r) => setImmediate(r));

/** A running runLiveCall whose seconds pass when the test says so. */
export function makeStandIn({
  seconds,
  fails = false,
  consent = true,
  saves = () => true,
  expensive,
  /** "budget" or "off" when there is no money for the next minute. */
  money = () => false,
  limit = "minutes",
  alive,
}) {
  const { runLiveCall } = makeLoader(
    {},
    { console: { error() {} } },
  )("src/lib/live/live-call.server.ts");
  let now = 1_000_000;
  let tick = () => {};
  let wake = () => {};
  const queue = [];
  const c = { sent: [], booked: [], closed: 0, gone: new AbortController() };
  c.say = (e) => (queue.push(e), wake());
  const control = {
    created: { session: { id: "s" }, transport: { sdp: "v=0" } },
    send: async () => {},
    close: async () => (c.closed++, wake()),
    async *[Symbol.asyncIterator]() {
      for (;;) {
        if (queue.length) yield queue.shift();
        else if (c.closed) return;
        else await new Promise((r) => (wake = r));
      }
    },
  };
  let reserved = Math.min(60, seconds);
  c.result = runLiveCall({
    control,
    firstSeconds: seconds,
    emit: (e) => (c.sent.push({ ...e }), true),
    gone: c.gone.signal,
    timeLeft: async () => {
      if (fails) throw new Error("down");
      return { seconds: seconds - reserved, limit };
    },
    book: async (total, over) => {
      if (!saves(total, over)) throw new Error("not saved");
      reserved = total;
      const none = !over && money();
      if (none) return none;
      c.booked.push([Math.round(total), over]);
      return "saved";
    },
    tooExpensive: expensive,
    alive,
    consent: async () => consent,
    now: () => now,
    setInterval: (fn) => ((tick = fn), 1),
    clearInterval: () => (tick = () => {}),
  });
  c.second = async () => {
    await turn();
    now += 1000;
    tick();
    await turn();
  };
  return c;
}

/**
 * `rows` is ai_log. `access` is the answer of public.app_access (an Error: it cannot be read) for a
 * customer; without it the account is a tester's.
 */
export function fakeDb({
  access,
  rows = [],
  rowsFail = false,
  consent = GRANTED,
  slow = 0,
  saves = () => true,
  /** How often the account has started in this minute. */
  hits = () => 1,
  /** The account remembers: what is stored of it is read, and marked as used. */
  memories = null,
  /** Holds every answer back until the test lets it go; instead of `slow`. */
  gate = null,
  /** Do new rows arrive? */
  inserts = () => true,
} = {}) {
  const inserted = [];
  /** Everything that is not only read, in this order. */
  const writes = [];
  const READS = ["has_role", "app_access", "has_active_subscription"];
  const wait = () => gate?.() ?? (slow ? new Promise((r) => setTimeout(r, slow)) : null);
  return {
    gate,
    inserted,
    writes,
    rows,
    test: access === undefined,
    async rpc(name, args) {
      if (!READS.includes(name)) writes.push(name);
      await wait();
      if (name === "rate_limit_hit") return { data: await hits(), error: null };
      if (name === "has_role")
        return { data: access === undefined && args._role === "tester", error: null };
      if (name === "app_access")
        return access instanceof Error
          ? { data: null, error: { code: "57014", message: "down" } }
          : { data: access ?? null, error: null };
      return { data: false, error: null };
    },
    from(table) {
      const filters = [];
      let change = null;
      let slice = [0, Infinity];
      const q = new Proxy(
        {},
        {
          get(_t, k) {
            if (k === "insert")
              return async (r) => {
                writes.push(`insert ${table}`);
                await wait();
                if (!inserts(r)) return { error: { message: "down" } };
                if (r.id && rows.some((x) => x.id === r.id)) return { error: { code: "23505" } };
                const row = { created_at: new Date().toISOString(), ...r };
                inserted.push({ table, ...r });
                if (table === "ai_log") rows.push(row);
                return { error: null };
              };
            if (["upsert", "delete"].includes(k)) writes.push(`${k} ${table}`);
            if (k === "update") return (r) => (writes.push(`update ${table}`), (change = r), q);
            if (k === "maybeSingle" || k === "single")
              return async () => {
                await wait();
                return {
                  data:
                    table === "user_prefs"
                      ? { consent_json: consent, memory_enabled: !!memories }
                      : null,
                  error: null,
                };
              };
            if (k === "then") {
              const run = async () => {
                await wait();
                if (rowsFail && table === "ai_log") return { data: null, error: {} };
                const hit =
                  table === "ai_log"
                    ? rows.filter((r) => filters.every((f) => f(r)))
                    : table === "ai_memory"
                      ? (memories ?? [])
                      : [];
                if (!change)
                  return { data: hit.slice(...slice).map((r) => ({ ...r })), error: null };
                if (!saves(change)) return { data: null, error: { message: "down" } };
                hit.forEach((r) => Object.assign(r, change));
                return { data: hit, error: null };
              };
              return (res, rej) => run().then(res, rej);
            }
            if (k === "in") return (c, v) => (filters.push((r) => v.includes(r[c])), q);
            if (k === "eq") return (c, v) => (filters.push((r) => r[c] === v), q);
            if (k === "neq") return (c, v) => (filters.push((r) => r[c] !== v), q);
            if (k === "range") return (a, b) => ((slice = [a, b + 1]), q);
            if (k === "gt") return (c, v) => (filters.push((r) => r[c] > v), q);
            return () => q;
          },
        },
      );
      return q;
    },
  };
}

/** POST /api/live after sign-in, with the real checks and the real prompt. */
export async function startCall({
  env = { OPENAI_API_KEY: "example", LOVABLE_API_KEY: "example" },
  messages = [],
  now,
  admin = null,
  events = [],
  hold = false,
  engineName = "direct",
  refuse = null,
  only = null,
  call,
  /** The check of the account that runs beside the start (verifyTester). */
  entered,
  ahead = true,
  after,
  /** The page goes away. */
  signal,
  /** How long the voice service takes. */
  engineMs = 0,
  /** Or until this has happened. */
  until = null,
  /** Does the voice service confirm that a call is hung up? */
  sure = true,
  /** `server.gone = true`: the hosting has stopped this server; nothing of it is heard of again. */
  server = {},
  report,
  ...db
}) {
  const engine = [];
  admin ??= fakeDb(db);
  /** The calls at the voice service. They go on when a server is stopped. */
  const provider = (admin.provider ??= Object.assign(new Map(), { stop: {} }));
  const never = new Proxy({}, { get: (_t, k) => (k === "then" ? () => {} : () => never) });
  const books = { ...admin, from: (t) => (server.gone ? never : admin.from(t)) };
  const clock = typeof now === "function" ? now : () => now ?? Date.now();
  class Clock extends Date {
    constructor(...a) {
      super(...(a.length ? a : [clock()]));
    }
    static now() {
      return clock();
    }
  }
  const load = makeLoader(
    {
      "@/integrations/supabase/client.server": { supabaseAdmin: books },
      "@supabase/supabase-js": { createClient: () => books },
      "@/lib/ops/alert.server": { notifyOwnerAsync() {} },
      "@/lib/ai/memory-extractor.server": { extractAndStoreMemories: async () => {} },
      ws: { WebSocket: class {} },
      "@lovable.dev/ai-gateway": {
        connectLive: async (o) => {
          engine.push(o);
          return {
            created: { session: { id: "g" }, transport: { sdp: "v=0" } },
            send: async () => {},
            close: async () => {},
            async *[Symbol.asyncIterator]() {
              yield* events;
            },
          };
        },
      },
      "./realtime-control.server": {
        REALTIME_MODEL: "stand-in",
        hangUpRealtime: async (_key, id) => provider.stop[id]?.(),
        connectRealtime: async (o) => {
          engine.push(o);
          provider.asked = true;
          if (admin.gate) await admin.gate();
          await until;
          if (engineMs) await new Promise((r) => setTimeout(r, engineMs));
          if (refuse) throw refuse;
          let stop;
          const over = new Promise((r) => (stop = r));
          const id = `rtc_${provider.size + 1}`;
          provider.set(id, "running");
          const close = (provider.stop[id] = () => (provider.set(id, "ended"), stop()));
          return {
            created: { session: { id }, transport: { sdp: "v=0" } },
            send: async () => {},
            close: async () => (close(), sure),
            async *[Symbol.asyncIterator]() {
              yield* events;
              if (hold) await over;
            },
          };
        },
      },
    },
    {
      Response,
      Headers,
      Request,
      URL,
      ReadableStream,
      TextEncoder,
      AbortController,
      AbortSignal,
      Intl,
      setTimeout,
      clearTimeout,
      setInterval: (fn, ms) => {
        const t = setInterval(() => (server.gone ? clearInterval(t) : fn()), ms);
        return t;
      },
      clearInterval,
      console: { error() {}, info() {}, warn() {}, log() {} },
      Date: Clock,
      process: {
        env: { SUPABASE_URL: "https://x.test", SUPABASE_SERVICE_ROLE_KEY: "example", ...env },
      },
    },
  );
  const mod = load("src/lib/live/start-call.server.ts");
  if (report)
    return load("src/lib/live/voice-minutes.server.ts").endReportedCall(books, USER, report);
  if (only === "ready") return { ready: await mod.voiceReady(admin, USER) };
  const res = await mod.startLiveCall(
    new Request("https://x.test/api/live", {
      method: "POST",
      signal,
      body: JSON.stringify({ sdp: "v=0\r\n", messages, call, after }),
    }),
    USER,
    {
      engine: engineName,
      entered:
        entered === undefined || entered instanceof Promise
          ? Promise.resolve(entered ?? true).then((ok) =>
              ok
                ? { allowed: true, test: admin.test ?? true }
                : new Response("{}", { status: 401 }),
            )
          : entered,
      ahead,
    },
  );
  return { res, engine, admin };
}
