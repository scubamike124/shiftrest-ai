// Stand-ins for the sign-in and the server functions. run.mjs sets window.world before the page loads.
type World = {
  user: string | null;
  access: Record<string, unknown> | null;
  /** The account the Apple subscription belongs to, or null. */
  owner: string | null;
  stripe: boolean;
  iapReady: boolean;
  serverDown: boolean;
  calls: string[];
  places: { id: string; kind: string; label: string; address: string }[];
};
const world = () => (window as unknown as { world: World }).world;
const called = (name: string) => world().calls.push(name);
const listeners = new Set<(event: string, session: unknown) => void>();
const session = () => (world().user ? { user: { id: world().user }, access_token: "x" } : null);
export const supabase = {
  auth: {
    getSession: async () => ({ data: { session: session() }, error: null }),
    onAuthStateChange(cb: (event: string, s: unknown) => void) {
      listeners.add(cb);
      queueMicrotask(() => cb("INITIAL_SESSION", session()));
      return { data: { subscription: { unsubscribe: () => listeners.delete(cb) } } };
    },
  },
  from: () => ({}),
};
Object.assign(window, {
  signInAs(user: string | null) {
    world().user = user;
    for (const cb of [...listeners]) cb(user ? "SIGNED_IN" : "SIGNED_OUT", session());
  },
});

const DAY = 86_400_000;
const mine = () => !!world().user && world().owner === world().user;
const down = () => {
  if (world().serverDown) throw new Error("Failed to fetch");
};
function status() {
  const until = Date.parse("2027-01-25T12:00:00Z");
  const channel = (source: string) => ({
    source,
    plan: "monthly",
    state: "active",
    expiresAt: until,
    willRenew: true,
    environment: "live",
  });
  const channels = [
    ...(world().stripe ? [channel("stripe")] : []),
    ...(mine() ? [channel("apple")] : []),
  ];
  return {
    iapReady: world().iapReady,
    appleManagementUrl: null,
    entitlement: {
      active: channels.length > 0,
      source: channels[0]?.source ?? null,
      plan: channels[0]?.plan ?? null,
      state: channels[0] ? "active" : "none",
      expiresAt: channels[0]?.expiresAt ?? null,
      willRenew: channels.length > 0,
      channels,
      hasStripe: world().stripe,
      hasApple: mine(),
      duplicateBilling: channels.length > 1,
      stripeBillingIssue: false,
    },
  };
}
export async function getEntitlementStatus() {
  called("status");
  return status();
}
export async function syncMyStoreEntitlement({ data }: { data: { held: string[] } }) {
  called("sync");
  down();
  if (data.held.length && !world().owner) world().owner = world().user;
  if (mine()) world().access = { state: "premium" };
  return { ...status(), held: !data.held.length ? "none" : mine() ? "mine" : "other" };
}
export async function getMyAccess() {
  return world().access;
}
export async function startMyFreeAccess() {
  called("start");
  if (world().serverDown) throw new Error("Failed to fetch");
  const now = Date.now();
  world().access = {
    state: "free",
    startedAt: new Date(now).toISOString(),
    endsAt: new Date(now + DAY).toISOString(),
  };
  return { access: world().access };
}
export async function getAIAllowanceFn() {
  called("allowance");
  return {};
}
export async function listTrafficDestinations() {
  down();
  return world().places;
}
export async function deleteTrafficDestination({ data }: { data: { id: string } }) {
  world().places = world().places.filter((p) => p.id !== data.id);
}
export const geocodeTrafficQuery = async () => ({ ok: false });
export const upsertTrafficDestination = async () => undefined;
