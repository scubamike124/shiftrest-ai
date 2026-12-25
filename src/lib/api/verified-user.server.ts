import type { SupabaseClient } from "@supabase/supabase-js";

/**
 * The user id of a valid access token, or null. getClaims checks signature and
 * expiry here with the project's cached public key, as every server function
 * already does (requireSupabaseAuth). Asking the auth server cost one network
 * round trip on each of the three requests of a spoken turn, one after the
 * other. A project that still signs with a shared secret is asked as before
 * (getClaims does that by itself). A session that was signed out stays valid
 * until its token expires (at most an hour), as it does for the database.
 */
export async function verifiedUserId(
  supa: Pick<SupabaseClient, "auth">,
  token: string,
): Promise<string | null> {
  const { data, error } = await supa.auth.getClaims(token);
  const claims = data?.claims;
  if (error || !claims?.sub || claims.role !== "authenticated") return null;
  return claims.sub;
}
