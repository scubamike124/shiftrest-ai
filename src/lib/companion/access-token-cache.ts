// The signed-in user's access token, kept in memory so a spoken turn does not queue behind
// `supabase.auth.getSession()` (an async, lock-guarded storage read) on the way to every TTS
// request. Pure + dependency-free: the session source is injected, so tests need no Supabase.
//
// Safe by construction:
//   * a token is served from memory only while it has more than `skewMs` left (60 s by default);
//     a token without a known expiry is never cached;
//   * `set()` is fed from the auth state listener (sign-in, refresh, sign-out), so a refreshed or
//     revoked session replaces / clears the cached one at once;
//   * anything else falls through to the real `getSession()`, which also refreshes a stale token.

export type CachedSession = { access_token: string; expires_at?: number | null } | null;

export type AccessTokenCache = {
  /** The access token, from memory when still comfortably valid, else from the session source. */
  get(): Promise<string | null>;
  /** Called with every session the auth listener reports (null = signed out). */
  set(session: CachedSession): void;
  clear(): void;
  /** True when get() would answer from memory right now (no storage read). */
  isWarm(): boolean;
};

export function createAccessTokenCache(deps: {
  getSession: () => Promise<CachedSession>;
  now?: () => number;
  skewMs?: number;
}): AccessTokenCache {
  const now = deps.now ?? Date.now;
  const skewMs = deps.skewMs ?? 60_000;
  let token: string | null = null;
  let expiresAtMs = 0;

  const remember = (s: CachedSession) => {
    if (s && s.access_token && typeof s.expires_at === "number" && s.expires_at > 0) {
      token = s.access_token;
      expiresAtMs = s.expires_at * 1000;
    } else {
      token = null;
      expiresAtMs = 0;
    }
  };
  const warm = () => token !== null && expiresAtMs - now() > skewMs;

  return {
    isWarm: warm,
    async get() {
      if (warm()) return token;
      const s = await deps.getSession();
      remember(s);
      return s?.access_token ?? null;
    },
    set: remember,
    clear() {
      token = null;
      expiresAtMs = 0;
    },
  };
}
