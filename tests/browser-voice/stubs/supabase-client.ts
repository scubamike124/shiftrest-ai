// Stand-in for @/integrations/supabase/client: a signed-in TEST session and empty tables.
// No network, no real project, no customer data.
const user = { id: "00000000-0000-4000-8000-000000000001", email: "tester@example.invalid" };
const session = {
  access_token: "test-access-token",
  refresh_token: "test-refresh-token",
  token_type: "bearer",
  expires_in: 3600,
  expires_at: Math.floor(Date.now() / 1000) + 3600,
  user,
};
type Row = Record<string, unknown>;
const tables: Record<string, Row | null> = {
  user_prefs: {
    preferred_name: "Tester",
    assistant_name: "Aura",
    assistant_mode: new URLSearchParams(location.search).has("companionOff") ? "coach" : "companion",
    memory_enabled: false,
    onboarded_at: "2026-01-01T00:00:00Z",
    voice_id: null,
    notifications: false,
  },
};
function query(table: string) {
  const result = () => ({ data: tables[table] ?? null, error: null });
  const list = () => ({ data: tables[table] ? [tables[table]] : [], error: null, count: 0 });
  const q: Record<string, unknown> = {};
  const chain = new Proxy(q, {
    get(_t, key) {
      if (key === "then") return (res: (v: unknown) => void) => res(list());
      if (key === "maybeSingle" || key === "single") return async () => result();
      return () => chain;
    },
  });
  return chain;
}
const authListeners = new Set<(event: string, s: unknown) => void>();
export const supabase = {
  auth: {
    getSession: async () => ({ data: { session }, error: null }),
    getUser: async () => ({ data: { user }, error: null }),
    refreshSession: async () => ({ data: { session }, error: null }),
    onAuthStateChange: (cb: (event: string, s: unknown) => void) => {
      authListeners.add(cb);
      return { data: { subscription: { unsubscribe: () => authListeners.delete(cb) } } };
    },
    signOut: async () => ({ error: null }),
  },
  from: (table: string) => query(table),
  rpc: async () => ({ data: null, error: null }),
  functions: { invoke: async () => ({ data: null, error: null }) },
  channel: () => {
    const ch: Record<string, unknown> = {};
    ch.on = () => ch;
    ch.subscribe = () => ch;
    ch.unsubscribe = () => undefined;
    return ch;
  },
  removeChannel: () => undefined,
  storage: { from: () => ({ getPublicUrl: () => ({ data: { publicUrl: "" } }) }) },
};
