// Stand-ins for the live voice tests: a voice service with a clock of its own, and a database.
import { GRANTED, makeLoader, USER } from "./_ai-route-harness.mjs";
export { GRANTED, makeLoader, USER };

const turn = () => new Promise((r) => setImmediate(r));

/** A running runLiveCall whose seconds pass when the test says so. */
export function makeStandIn({ seconds, limit = "minutes", fails = false, consent = true }) {
  const { runLiveCall } = makeLoader(
    {},
    { console: { error() {} } },
  )("src/lib/live/live-call.server.ts");
  let now = 1_000_000;
  let tick = () => {};
  let wake = () => {};
  const queue = [];
  const c = { sent: [], charged: [], closed: 0, gone: new AbortController() };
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
  let used = 0;
  c.result = runLiveCall({
    control,
    firstSeconds: seconds,
    emit: (e) => (c.sent.push({ ...e }), true),
    gone: c.gone.signal,
    timeLeft: async () => {
      if (fails) throw new Error("down");
      return {
        seconds: limit === "access" ? seconds - (now - 1_000_000) / 1000 : seconds - used,
        limit,
      };
    },
    charge: async (s) => {
      used += s;
      c.charged.push(s);
    },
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

/** `access` is the answer of public.app_access (an Error: it cannot be read), `rows` is ai_log. */
export function fakeDb({ access, rows = [], rowsFail = false, consent = GRANTED } = {}) {
  const inserted = [];
  return {
    inserted,
    async rpc(name) {
      if (name === "app_access")
        return access instanceof Error
          ? { data: null, error: { code: "57014", message: "down" } }
          : { data: access, error: null };
      if (name === "rate_limit_hit") return { data: 1, error: null };
      return { data: false, error: null };
    },
    from(table) {
      const filters = [];
      const q = new Proxy(
        {},
        {
          get(_t, k) {
            if (k === "insert")
              return async (r) => (inserted.push({ table, ...r }), { error: null });
            if (k === "maybeSingle" || k === "single")
              return async () => ({
                data: table === "user_prefs" ? { consent_json: consent } : null,
                error: null,
              });
            if (k === "then") {
              const data = table === "ai_log" ? rows.filter((r) => filters.every((f) => f(r))) : [];
              const out =
                rowsFail && table === "ai_log" ? { data: null, error: {} } : { data, error: null };
              return (res, rej) => Promise.resolve(out).then(res, rej);
            }
            if (k === "eq") return (c, v) => (filters.push((r) => r[c] === v), q);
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
  ...db
}) {
  const engine = [];
  const admin = fakeDb(db);
  class Clock extends Date {
    constructor(...a) {
      super(...(a.length ? a : [now ?? Date.now()]));
    }
    static now() {
      return now ?? Date.now();
    }
  }
  const load = makeLoader(
    {
      "@/integrations/supabase/client.server": { supabaseAdmin: admin },
      "@supabase/supabase-js": { createClient: () => admin },
      "@/lib/ops/alert.server": { notifyOwnerAsync() {} },
      "@/lib/ai/memory-extractor.server": { extractAndStoreMemories: async () => {} },
      ws: { WebSocket: class {} },
      "@lovable.dev/ai-gateway": {},
      "./realtime-control.server": {
        REALTIME_MODEL: "stand-in",
        connectRealtime: async (o) => {
          engine.push(o);
          return {
            created: { session: { id: "s" }, transport: { sdp: "v=0" } },
            send: async () => {},
            close: async () => {},
            async *[Symbol.asyncIterator]() {},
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
      setInterval,
      clearInterval,
      console: { error() {}, info() {}, warn() {}, log() {} },
      Date: Clock,
      process: {
        env: { SUPABASE_URL: "https://x.test", SUPABASE_SERVICE_ROLE_KEY: "example", ...env },
      },
    },
  );
  const res = await load("src/lib/live/start-call.server.ts").startLiveCall(
    new Request("https://x.test/api/live", {
      method: "POST",
      body: JSON.stringify({ sdp: "v=0\r\n", messages }),
    }),
    USER,
    { engine: "direct" },
  );
  return { res, engine, admin };
}
