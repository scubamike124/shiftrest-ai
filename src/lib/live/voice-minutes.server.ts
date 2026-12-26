/**
 * A tester's call in the books: one row in ai_log (intent live_voice). Its latency_ms is the time booked so
 * far: always the running block in advance, and the connected time once the call is over. The server that
 * runs a call can be stopped at any moment (the hosting may do so when the page goes away), so the row holds
 * all that is needed to end the call from outside: its page does that, or the next call. Its money counts
 * against the one limit of all real voice calls (voice-money.server.ts). The rows carry no tokens, so
 * talking never reduces the allowance for typed coaching, and never a word that was said. SERVER ONLY.
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import { hangUp } from "./engines.server";
import {
  GPT_LIVE_USD_PER_MINUTE,
  LIVE_LIMITS,
  TRANSCRIPTION_USD_PER_MINUTE,
  UNHEARD_USD,
  UNSEEN_ANSWER_USD,
  VOICE_MINUTES,
  type LiveEngine,
} from "./live-pricing";
import { BUDGET_USD, LIVE_VOICE_INTENT, spentUsd } from "./voice-money.server";

export { LIVE_VOICE_INTENT };
const WINDOW_MS = 30 * 24 * 3_600_000;

export type VoiceTime = { seconds: number; limit: "minutes" };

/** Seconds left in these 30 days. Throws when it cannot be known (the caller then starts nothing). */
export async function voiceTimeLeft(
  admin: SupabaseClient,
  userId: string,
  now = Date.now(),
): Promise<VoiceTime> {
  const { data, error } = await admin
    .from("ai_log")
    .select("latency_ms")
    .eq("user_id", userId)
    .eq("intent", LIVE_VOICE_INTENT)
    .gt("created_at", new Date(now - WINDOW_MS).toISOString())
    .gt("latency_ms", 0)
    .limit(1000);
  if (error || !data || data.length >= 1000) throw new Error("voice_minutes_unavailable");
  const used = (data as { latency_ms: number }[]).reduce((n, r) => n + r.latency_ms, 0) / 1000;
  return {
    seconds: Math.max(0, Math.floor(VOICE_MINUTES.tester * 60 - used)),
    limit: "minutes",
  };
}

/** A call that was not heard of for this long is over (a server that stopped in the middle of it). */
const OPEN_MS = 120_000;
/** The last sign of life of a call can be this old while it is still running. */
const SEEN_MS = 2 * LIVE_LIMITS.HEARTBEAT_SECONDS * 1000;

/** What the row of a running call says in `error`, as JSON. */
type OpenNote = {
  /** Not there in calls of the version before, whose beginning was not written down. */
  v: 2;
  engine: LiveEngine;
  /** Booked: the most the call can cost until its next booking. */
  usd: number;
  until: number;
  /** The provider's own id of the call, and since when the provider has it. */
  pid?: string;
  began?: number;
  /** Last sign of life of the server that runs the call, and the cost reported to it by then. */
  seen?: number;
  used?: number;
  /** The id of the connection this one was made for again. */
  after?: string;
};
type OpenRow = {
  id: string;
  user_id: string;
  created_at: string;
  latency_ms: number;
  error: string | null;
};

export type VoiceCall = {
  id: string;
  /** Seconds booked for the first block. */
  firstSeconds: number;
  /** The provider has accepted the call. False when it was ended in the meantime: it must not go on. */
  began(pid: string): Promise<boolean>;
  /** A sign of life with the cost so far. False when somebody else has ended the call. */
  alive(used: number): Promise<boolean>;
  /**
   * The whole call so far: seconds and dollars, always ahead of what is really used; `over` closes it with
   * the real figures and the measured numbers. "budget": the money limit does not allow it, and nothing is
   * changed. "ended": the call has been closed by its page or by the account's next call. Throws when it
   * cannot be saved.
   */
  book(
    seconds: number,
    usd: number,
    over: boolean,
    facts?: Record<string, unknown>,
  ): Promise<"saved" | "budget" | "ended">;
};

const note = (r: Pick<OpenRow, "error">): Partial<OpenNote> => {
  try {
    return JSON.parse(r.error ?? "{}") as Partial<OpenNote>;
  } catch {
    return {};
  }
};

/** Changes a running call. False when it is not running any more. */
async function change(
  admin: SupabaseClient,
  id: string,
  values: Record<string, unknown>,
): Promise<boolean> {
  for (let i = 0; i < 2; i++) {
    const { data, error } = await admin
      .from("ai_log")
      .update(values as never)
      .eq("id", id)
      .eq("status", "open")
      .select("id");
    if (!error && data) return data.length === 1;
  }
  throw new Error("voice_call_not_saved");
}

/** The running calls of one account, or of all. */
async function openRows(admin: SupabaseClient, userId?: string): Promise<OpenRow[]> {
  let q = admin
    .from("ai_log")
    .select("id,user_id,created_at,latency_ms,error")
    .eq("intent", LIVE_VOICE_INTENT)
    .eq("status", "open");
  if (userId) q = q.eq("user_id", userId);
  const { data, error } = await q.limit(1000);
  if (error || !data) throw new Error("voice_calls_unknown");
  return data as OpenRow[];
}

/**
 * Ends a call from outside: in the books with what it has really used, and at the provider. The server
 * that ran it may have been stopped at any moment, so nothing is asked of it; if it still runs, it notices
 * at its next sign of life. `idle`: the page says that no answer was on its way.
 */
async function endRow(
  admin: SupabaseClient,
  r: OpenRow,
  why: string,
  idle = false,
  /** Goes on after the answer: a new call does not wait until the voice service has hung up the old one. */
  background?: (work: Promise<unknown>) => void,
) {
  const n = note(r);
  const engine: LiveEngine = n.engine === "gateway" ? "gateway" : "direct";
  const end = Math.min(Date.now(), (n.seen ?? n.began ?? 0) + SEEN_MS);
  // Not known at the provider: nobody has talked, and no time is counted. A small sum is, because the provider
  // may have made the call in the moment before its name was saved. Of an old call the cost stays counted.
  const seconds = n.began ? Math.min(r.latency_ms, Math.max(0, end - n.began)) / 1000 : 0;
  const usd =
    engine === "gateway"
      ? ((seconds + LIVE_LIMITS.CLOSING_SECONDS) * GPT_LIVE_USD_PER_MINUTE) / 60
      : n.began
        ? (n.used ?? 0) +
          (idle ? 0 : UNSEEN_ANSWER_USD) +
          (seconds * TRANSCRIPTION_USD_PER_MINUTE) / 60
        : UNHEARD_USD;
  const counted = n.v ? Math.max(n.used ?? 0, Math.min(n.usd ?? 0, usd)) : (n.usd ?? 0);
  const mine = await change(admin, r.id, {
    latency_ms: Math.round(seconds * 1000),
    status: "ok",
    error: JSON.stringify({
      engine,
      usd: Number(counted.toFixed(6)),
      reason: why,
      connected: !!n.began,
    }),
  });
  if (!mine || !n.pid) return;
  const over = hangUp(engine, n.pid);
  if (background) return background(over);
  await Promise.race([over, new Promise((ok) => setTimeout(ok, 2000))]);
}

const lost = (r: OpenRow) => !((note(r).until ?? 0) > Date.now());

/** What `openVoiceCall` has to know, read in one go and before anything is decided. */
export type Books = { open: OpenRow[]; time: VoiceTime };
export async function readBooks(admin: SupabaseClient, userId: string): Promise<Books> {
  const [open, time] = await Promise.all([openRows(admin), voiceTimeLeft(admin, userId)]);
  return { open, time };
}

/** Calls nobody has heard of for two minutes: what was booked for them and not used comes back. */
export async function endLostCalls(admin: SupabaseClient): Promise<void> {
  for (const r of await openRows(admin)) if (lost(r)) await endRow(admin, r, "lost");
}

export const isCallId = (x: unknown): x is string =>
  typeof x === "string" && /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(x);

/**
 * The page says that its call is over. The page knows the id before the server does, so this can come
 * first: then the id is taken, and a start that is still on its way cannot begin.
 */
export async function endReportedCall(
  admin: SupabaseClient,
  userId: string,
  report: { call?: unknown; engine?: unknown; idle?: unknown },
  background?: (work: Promise<unknown>) => void,
): Promise<void> {
  const id = report.call;
  if (!isCallId(id)) return;
  const end = async () => {
    const r = (await openRows(admin, userId)).find((x) => x.id === id);
    if (r) await endRow(admin, r, "page", report.idle === true, background);
    return !!r;
  };
  if (await end()) return;
  const { error } = await admin.from("ai_log").insert({
    id,
    user_id: userId,
    intent: LIVE_VOICE_INTENT,
    model: "none",
    prompt_tokens: 0,
    completion_tokens: 0,
    latency_ms: 0,
    status: "ok",
    error: JSON.stringify({
      engine: report.engine === "gateway" ? "gateway" : "direct",
      usd: 0,
      refused: "ended_before_start",
    }),
  } as never);
  if (error) await end(); // it has begun in this very moment, or it was closed already
}

/**
 * Books the first block. An account has one call at a time, and the newest one wins: a call before it is
 * ended, also when nobody has closed it. Written first and looked at afterwards, so of two starts at the
 * same moment each sees the other, and both agree which one is newer.
 */
export async function openVoiceCall(
  admin: SupabaseClient,
  userId: string,
  engine: LiveEngine,
  model: string,
  firstUsd: number,
  o: {
    id?: string;
    /** The page's connection before this one, which has failed. However late it books, it is not newer. */
    after?: string;
    books?: Books | Promise<Books>;
    background?: (work: Promise<unknown>) => void;
    /** May the account start now? Its running call is not touched before this is known. */
    allowed?: Promise<boolean>;
  } = {},
): Promise<VoiceCall | "replaced" | "minutes" | "budget"> {
  const { id = crypto.randomUUID(), after, background, allowed = Promise.resolve(true) } = o;
  const books = await (o.books ?? readBooks(admin, userId));
  let { time } = books;
  const old = books.open.filter((r) => r.user_id === userId || lost(r));
  if (old.some((r) => note(r).after === id)) return "replaced";
  if (old.length) {
    if (!(await allowed)) throw new Error("rate_limited");
    await Promise.all(
      old.map((r) =>
        endRow(admin, r, r.user_id === userId ? "next_call" : "lost", false, background),
      ),
    );
    time = await voiceTimeLeft(admin, userId); // what they had booked is free again
  }
  if (time.seconds < LIVE_LIMITS.SHORTEST_CALL_SECONDS) return "minutes";
  const firstSeconds = Math.min(LIVE_LIMITS.BLOCK_SECONDS, time.seconds);
  const now: OpenNote = {
    v: 2,
    engine,
    usd: Number(firstUsd.toFixed(6)),
    until: Date.now() + OPEN_MS,
    ...(after && { after }),
  };
  let seconds = firstSeconds;
  const open = () => ({
    latency_ms: Math.round(seconds * 1000),
    status: "open",
    error: JSON.stringify(now),
  });
  const { error } = await admin.from("ai_log").insert({
    id,
    user_id: userId,
    intent: LIVE_VOICE_INTENT,
    model,
    prompt_tokens: 0,
    completion_tokens: 0,
    ...open(),
  } as never);
  if (error) throw new Error("voice_call_not_saved");

  // One after the other, and nothing after the end.
  let last: Promise<unknown> = Promise.resolve();
  let closed = false;
  /** The provider's name of the call is really in the books. */
  let named = false;
  const inTurn = <T>(work: () => Promise<T>): Promise<T> => {
    const p = last.catch(() => undefined).then(work);
    last = p;
    return p;
  };
  /** Every change is a sign of life, too. */
  const save = (values: Partial<OpenNote>) => {
    Object.assign(now, values, { seen: Date.now(), until: Date.now() + OPEN_MS });
    return change(admin, id, open());
  };
  const book: VoiceCall["book"] = async (total, usd, over, facts) => {
    if (closed) return last.then(() => "ended" as const);
    closed = over;
    return inTurn(async () => {
      if (over) {
        const error = JSON.stringify({ engine, usd: Number(usd.toFixed(6)), ...facts });
        const row = { latency_ms: Math.round(total * 1000), status: "ok", error };
        if (await change(admin, id, row)) return "saved";
        // Closed from outside before the provider's name of it was known: what was counted then was a guess.
        if (!named && usd > UNHEARD_USD) await admin.from("ai_log").update({ error }).eq("id", id);
        return "ended";
      }
      const before = { seconds, usd: now.usd };
      seconds = total;
      if (!(await save({ usd: Number(usd.toFixed(6)) }))) return "ended";
      if ((await spentUsd(admin)) <= BUDGET_USD) return "saved";
      seconds = before.seconds;
      return (await save({ usd: before.usd })) ? "budget" : "ended";
    });
  };
  try {
    if (!(await allowed)) throw new Error("rate_limited");
    const [all, spent] = await Promise.all([openRows(admin, userId), spentUsd(admin)]);
    const mine = all.find((r) => r.id === id);
    const order = (r: OpenRow) => `${new Date(r.created_at).toISOString()} ${r.id}`;
    const newer = (r: OpenRow) =>
      note(r).after === id || (r.id !== after && !!mine && order(r) > order(mine));
    if (!mine || all.some(newer)) {
      await book(0, 0, true, { refused: "replaced" });
      return "replaced";
    }
    const others = all.filter((r) => r.id !== id);
    for (const r of others) await endRow(admin, r, "next_call", false, background);
    if ((others.length ? await spentUsd(admin) : spent) > BUDGET_USD) {
      await book(0, 0, true, { refused: "budget" });
      return "budget";
    }
  } catch (e) {
    await book(0, 0, true, { refused: "unknown" }).catch(() => undefined);
    throw e;
  }
  return {
    id,
    firstSeconds,
    book,
    began: (pid) => inTurn(async () => (named = await save({ pid, began: Date.now() }))),
    alive: (used) => (closed ? Promise.resolve(true) : inTurn(() => save({ used }))),
  };
}
