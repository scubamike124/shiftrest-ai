// Keeps one account's cached cards from ever being shown to another.
//
// Cache keys already contain the user id (cache.ts). This adds the lifecycle:
//   - sign-out            -> every signed-in user's entries are removed
//   - sign-in as user X   -> every entry that is not X's is removed
//                            (covers a switch with no sign-out event, a shared
//                            device, or a sign-out that was interrupted)
//   - startup with a known session -> same purge, before any card renders
import { purgeOtherUsers } from "./cache";
import { HISTORY_KEY } from "../companion/action-history";
import { resetTtsProviderHealth } from "../companion/tts-fetch";
import { setUserScope } from "../user-scope";

/** Tab-scoped keys that hold AI-derived content with no user id in the key. */
const DEVICE_WIDE_SESSION_KEYS = ["rp_right_now_v1", "rp_whisper_dismissed_v1"];

/**
 * Remove AI-derived content that is not namespaced by account: other accounts' action history
 * (and the old device-wide copy) and the tab's unscoped session entries. Called whenever the
 * account changes or signs out.
 */
function purgeUnscoped(keepUserId: string | null): void {
  try {
    const ls = window.localStorage;
    const keep = keepUserId ? `${HISTORY_KEY}:${keepUserId}` : null;
    const drop: string[] = [];
    for (let i = 0; i < ls.length; i += 1) {
      const k = ls.key(i);
      if (k && (k === HISTORY_KEY || k.startsWith(`${HISTORY_KEY}:`)) && k !== keep) drop.push(k);
    }
    drop.forEach((k) => ls.removeItem(k));
  } catch {
    /* storage blocked */
  }
  try {
    for (const k of DEVICE_WIDE_SESSION_KEYS) window.sessionStorage.removeItem(k);
  } catch {
    /* storage blocked */
  }
}

type AuthLike = {
  onAuthStateChange: (
    cb: (event: string, session: { user?: { id?: string } } | null) => void,
  ) => { data: { subscription: { unsubscribe: () => void } } };
};

export function installOfflineCacheGuard(auth: AuthLike, currentUserId?: string | null): () => void {
  if (currentUserId) purgeOtherUsers(currentUserId);
  if (setUserScope(currentUserId ?? null)) resetTtsProviderHealth();
  purgeUnscoped(currentUserId ?? null);
  const { data } = auth.onAuthStateChange((event, session) => {
    const uid = session?.user?.id ?? null;
    // Same account (token refresh): nothing changes. A different account or a sign-out
    // drops per-account state held in memory (TTS cool-down) and unscoped stored content.
    if (setUserScope(uid)) {
      resetTtsProviderHealth();
      purgeUnscoped(uid);
    }
    if (event === "SIGNED_OUT" || !uid) {
      if (event === "SIGNED_OUT") purgeOtherUsers(null);
      return;
    }
    purgeOtherUsers(uid);
  });
  return () => data.subscription.unsubscribe();
}
