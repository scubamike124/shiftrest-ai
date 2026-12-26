import type { LiveEngine } from "./live-pricing";

/** The voice of the Companion, chosen by the owner (2026-12-26): OpenAI directly. The lab page still knows both. */
export const LIVE_ENGINE: LiveEngine = "direct";

/**
 * THE SWITCH for customers, off: they keep the voice they have. It is turned on together with the consent
 * and privacy text for live conversations, in one change (branch claude/restpilot-voice-on-2026-12-25).
 */
export const LIVE_VOICE_OPEN: boolean = false;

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
 * Is the token real, is it this account's, and is the account a tester's or an admin's? The same rule as
 * the lab gate (api/lab-gate.server.ts), asked in one go instead of one after the other.
 */
export async function verifyTester(
  request: Request,
  userId: string,
  admin: { rpc(name: string, args: object): PromiseLike<{ data: unknown }> },
): Promise<boolean> {
  const { requireUser } = await import("@/lib/api/auth.server");
  const [user, ...roles] = await Promise.all([
    requireUser(request),
    ...["tester", "admin"].map((_role) => admin.rpc("has_role", { _user_id: userId, _role })),
  ]);
  return "userId" in user && user.userId === userId && roles.some((r) => r.data === true);
}

/** Accounts with the tester or admin role, and nobody else (the lab gate, api/lab-gate.server.ts). */
export async function mayUseLiveVoice(request: Request): Promise<boolean> {
  const { requireLabAccess } = await import("@/lib/api/lab-gate.server");
  return (await requireLabAccess(request)) === null;
}
