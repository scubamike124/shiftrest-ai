// Keeps one account's cached cards from ever being shown to another.
//
// Cache keys already contain the user id (cache.ts). This adds the lifecycle:
//   - sign-out            -> every signed-in user's entries are removed
//   - sign-in as user X   -> every entry that is not X's is removed
//                            (covers a switch with no sign-out event, a shared
//                            device, or a sign-out that was interrupted)
//   - startup with a known session -> same purge, before any card renders
import { purgeOtherUsers } from "./cache";

type AuthLike = {
  onAuthStateChange: (
    cb: (event: string, session: { user?: { id?: string } } | null) => void,
  ) => { data: { subscription: { unsubscribe: () => void } } };
};

export function installOfflineCacheGuard(auth: AuthLike, currentUserId?: string | null): () => void {
  if (currentUserId) purgeOtherUsers(currentUserId);
  const { data } = auth.onAuthStateChange((event, session) => {
    const uid = session?.user?.id ?? null;
    if (event === "SIGNED_OUT" || !uid) {
      if (event === "SIGNED_OUT") purgeOtherUsers(null);
      return;
    }
    purgeOtherUsers(uid);
  });
  return () => data.subscription.unsubscribe();
}
