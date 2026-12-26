import type { LiveEngine } from "./live-pricing";

/** The voice of the Companion, chosen by the owner (2026-12-26): OpenAI directly. The lab page still knows both. */
export const LIVE_ENGINE: LiveEngine = "direct";

/**
 * THE SWITCH. false: customers keep the voice they have (routes/companion.tsx), and only accounts with
 * the tester or admin role get the live voice (the lab gate, api/lab-gate.server.ts). Turn it on
 * together with the consent and privacy text for live conversations, in one change.
 */
export const LIVE_VOICE_OPEN: boolean = true;

/**
 * The account a token names, not verified: good for reading ahead, never for an answer. `ahead`: it looks
 * like a running token of our own sign-in; for any other nothing is read before the real check.
 */
export function claimedUser(request: Request): { userId: string; ahead: boolean } | null {
  try {
    const part = (request.headers.get("authorization") ?? "").split(".")[1];
    const t = JSON.parse(atob(part.replace(/-/g, "+").replace(/_/g, "/"))) as {
      sub?: unknown;
      exp?: unknown;
      iss?: unknown;
    };
    if (typeof t.sub !== "string" || !/^[0-9a-f-]{36}$/i.test(t.sub)) return null;
    const running = typeof t.exp === "number" && t.exp * 1000 > Date.now();
    const ours = !!process.env.SUPABASE_URL && t.iss === `${process.env.SUPABASE_URL}/auth/v1`;
    return { userId: t.sub, ahead: running && ours };
  } catch {
    return null;
  }
}

/**
 * Is the token real and of this account, and is the account a tester's or an admin's? The same rule as the
 * lab gate (api/lab-gate.server.ts), asked in one go instead of one after the other. A Response refuses.
 */
export async function verifyUser(
  request: Request,
  userId: string,
  admin: { rpc(name: string, args: object): PromiseLike<{ data: unknown }> },
): Promise<{ allowed: boolean; test: boolean } | Response> {
  const { requireUser } = await import("@/lib/api/auth.server");
  const [user, ...roles] = await Promise.all([
    requireUser(request),
    ...["tester", "admin"].map((_role) => admin.rpc("has_role", { _user_id: userId, _role })),
  ]);
  if ("response" in user) return user.response;
  if (user.userId !== userId) return Response.json({ error: "Unauthorized" }, { status: 401 });
  const test = roles.some((r) => r.data === true);
  return { allowed: LIVE_VOICE_OPEN || test, test };
}

export async function mayUseLiveVoice(
  request: Request,
): Promise<{ allowed: boolean; test: boolean }> {
  const { requireLabAccess } = await import("@/lib/api/lab-gate.server");
  const test = (await requireLabAccess(request)) === null;
  return { allowed: LIVE_VOICE_OPEN || test, test };
}
