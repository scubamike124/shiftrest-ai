/**
 * A live voice call in the books: one row in ai_log (live_voice for tests, voice_call for customers). Its latency_ms is the time booked so
 * far: always the running block in advance, and the connected time once the call is over. The server that
 * runs a call can be stopped at any moment (the hosting may do so when the page goes away), so the row holds
 * all that is needed to end the call from outside: its page does that, or the next call. Its money counts
 * against the one limit of all test calls (voice-money.server.ts), a customer's not. The rows carry no tokens, so
 * talking never reduces the allowance for typed coaching, and never a word that was said. SERVER ONLY.
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import { getAppAccess } from "@/lib/entitlements/app-access.server";
import type { NoAccessReason } from "@/lib/entitlements/access-copy";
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
import {
  BUDGET_USD,
  CUSTOMER_DAILY_USD,
  CUSTOMER_VOICE_INTENT,
  customersSpentUsd,
  LIVE_VOICE_INTENT,
  spentUsd,
} from "./voice-money.server";

const INTENTS = [LIVE_VOICE_INTENT, CUSTOMER_VOICE_INTENT];

export { LIVE_VOICE_INTENT };
const WINDOW_MS = 30 * 24 * 3_600_000;

export type VoiceTime = {
  seconds: number;
  /** What ends the talking: the minutes, or the free 24 hours (or Premium) themselves. */
  limit: "minutes" | "access";
  /** "test": a tester or admin. The Premium minutes, and the dollar for all tests; whichever ends first. */
  plan: "test" | "premium" | "free" | "none";
  /** Only with "none". */
  reason?: NoAccessReason;
};

/** Is this account a tester or an admin? Throws when it cannot be known. */
async function isTest(admin: SupabaseClient, userId: string): Promise<boolean> {
  const all = await Promise.all(
    ["tester", "admin"].map((_role) => admin.rpc("has_role", { _user_id: userId, _role })),
  );
  if (all.some((r) => r.error)) throw new Error("voice_role_unknown");
  return all.some((r) => r.data === true);
}

/** Seconds left. Throws when it cannot be known (the caller then starts nothing). */
export async function voiceTimeLeft(
  admin: SupabaseClient,
  userId: string,
  now = Date.now(),
): Promise<VoiceTime> {
  const [test, own, { data, error }] = await Promise.all([
    isTest(admin, userId),
    getAppAccess(admin, userId).catch(() => null),
    admin
      .from("ai_log")
      .select("latency_ms,created_at")
      .eq("user_id", userId)
      .in("intent", INTENTS)
      .gt("created_at", new Date(now - WINDOW_MS).toISOString())
      .gt("latency_ms", 0)
      .limit(1000),
  ]);
  const access = test ? ({ state: "premium" } as const) : own;
  if (!access) throw new Error("The account's access could not be read");
  if (access.state === "none")
    return { seconds: 0, limit: "access", plan: "none", reason: access.reason };
  if (error || !data || data.length >= 1000) throw new Error("voice_minutes_unavailable");
  const since = access.state === "free" ? Date.parse(access.startedAt) : now - WINDOW_MS;
  const used =
    (data as { latency_ms: number; created_at: string }[])
      .filter((r) => Date.parse(r.created_at) > since)
      .reduce((n, r) => n + r.latency_ms, 0) / 1000;
  const plan = test ? "test" : access.state;
  const minutes = Math.max(0, Math.floor(VOICE_MINUTES[access.state] * 60 - used));
  const open =
    access.state === "free" ? Math.floor((Date.parse(access.endsAt) - now) / 1000) : Infinity;
  return open < minutes
    ? { seconds: Math.max(0, open), limit: "access", plan }
    : { seconds: minutes, limit: "minutes", plan };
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
  test: boolean;
  /** Seconds booked for the first block. */
  firstSeconds: number;
  /** The provider has accepted the call. False when it was ended in the meantime: it must not go on. */
  began(pid: string): Promise<boolean>;
  /** A sign of life with the cost so far. False when somebody else has ended the call. */
  alive(used: number): Promise<boolean>;
  /**
   * The whole call so far: seconds and dollars, always ahead of what is really used; `over` closes it with
   * the real figures and the measured numbers. "budget" (tests), "off" (customers): the money limit does not allow it, and nothing is
   * changed. "ended": the call has been closed by its page or by the account's next call. Throws when it
   * cannot be saved.
   */
  book(
    seconds: number,
    usd: number,
    over: boolean,
    facts?: Record<string, unknown>,
  ): Promise<"saved" | "budget" | "off" | "ended">;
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

type Whose = { userId: string } | "tests" | "customers";
/** The running calls of one account, of all tests, or of all customers. */
async function openRows(admin: SupabaseClient, whose: Whose): Promise<OpenRow[]> {
  const userId = typeof whose === "object" ? whose.userId : undefined;
  let q = admin
    .from("ai_log")
    .select("id,user_id,created_at,latency_ms,error")
    .in(
      "intent",
      userId ? INTENTS : [whose === "tests" ? LIVE_VOICE_INTENT : CUSTOMER_VOICE_INTENT],
    )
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

/** What `openVoiceCall` has to know, asked for in one go and before anything is decided. */
export type Books = {
  /** The account's running calls. */
  own: Promise<OpenRow[]>;
  tests: Promise<OpenRow[]>;
  time: Promise<VoiceTime>;
};
export function readBooks(admin: SupabaseClient, userId: string): Books {
  const books = {
    own: openRows(admin, { userId }),
    tests: openRows(admin, "tests"),
    time: voiceTimeLeft(admin, userId),
  };
  for (const p of Object.values(books)) p.catch(() => undefined);
  return books;
}

/**
 * Calls nobody has heard of for two minutes: what was booked for them and not used comes back. Those of
 * the account, or of all tests or all customers, who share a sum of money.
 */
export async function endLostCalls(admin: SupabaseClient, whose: Whose): Promise<void> {
  for (const r of await openRows(admin, whose)) if (lost(r)) await endRow(admin, r, "lost");
}

/** Is there money for `more` dollars? Of all tests, or of all customers today. Throws when it is not known. */
export async function affordable(admin: SupabaseClient, test: boolean, more = 0): Promise<boolean> {
  if (test) return (await spentUsd(admin)) + more <= BUDGET_USD;
  const fits = async () => (await customersSpentUsd(admin)) + more <= CUSTOMER_DAILY_USD;
  if (await fits()) return true;
  await endLostCalls(admin, "customers"); // what lost calls had booked comes back
  if (await fits()) return true;
  const { notifyOwnerAsync } = await import("@/lib/ops/alert.server");
  notifyOwnerAsync({
    severity: "critical",
    service: "live-voice",
    message: "customers_daily_limit_reached",
    meta: { usd: CUSTOMER_DAILY_USD },
  });
  return false;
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
    const r = (await openRows(admin, { userId })).find((x) => x.id === id);
    if (r) await endRow(admin, r, "page", report.idle === true, background);
    return !!r;
  };
  if (await end()) return;
  const { error } = await admin.from("ai_log").insert({
    id,
    user_id: userId,
    intent: CUSTOMER_VOICE_INTENT, // it has cost nothing, whoever it was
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
    books?: Books;
    background?: (work: Promise<unknown>) => void;
    /** May the account start now? Its running call is not touched before this is known. */
    allowed?: Promise<boolean>;
  } = {},
): Promise<VoiceCall | "replaced" | "budget" | "off" | { none: VoiceTime }> {
  const { id = crypto.randomUUID(), after, background, allowed = Promise.resolve(true) } = o;
  const books = o.books ?? readBooks(admin, userId);
  const [own, tests, first] = await Promise.all([books.own, books.tests, books.time]);
  // The account's own, and for a tester the lost ones of all tests, who share a sum of money.
  const others = first.plan === "test" ? tests.filter((r) => r.user_id !== userId && lost(r)) : [];
  if (own.some((r) => note(r).after === id)) return "replaced";
  if (own.length + others.length && !(await allowed)) throw new Error("rate_limited");
  await Promise.all([
    ...own.map((r) => endRow(admin, r, "next_call", false, background)),
    ...others.map((r) => endRow(admin, r, "lost", false, background)),
  ]);
  const time = own.length ? await voiceTimeLeft(admin, userId) : first; // what they had booked is free again
  if (time.seconds < LIVE_LIMITS.SHORTEST_CALL_SECONDS) return { none: time };
  const test = time.plan === "test";
  /** Customers are not told of money: the live voice makes way for the usual one. */
  const noMoney = test ? "budget" : "off";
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
    intent: test ? LIVE_VOICE_INTENT : CUSTOMER_VOICE_INTENT,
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
      if (await affordable(admin, test)) return "saved";
      seconds = before.seconds;
      return (await save({ usd: before.usd })) ? noMoney : "ended";
    });
  };
  try {
    if (!(await allowed)) throw new Error("rate_limited");
    const [all, fits] = await Promise.all([openRows(admin, { userId }), affordable(admin, test)]);
    const mine = all.find((r) => r.id === id);
    const order = (r: OpenRow) => `${new Date(r.created_at).toISOString()} ${r.id}`;
    const newer = (r: OpenRow) =>
      note(r).after === id || (r.id !== after && !!mine && order(r) > order(mine));
    if (!mine || all.some(newer)) {
      await book(0, 0, true, { refused: "replaced" });
      return "replaced";
    }
    const older = all.filter((r) => r.id !== id);
    for (const r of older) await endRow(admin, r, "next_call", false, background);
    if (!(fits || (older.length > 0 && (await affordable(admin, test))))) {
      await book(0, 0, true, { refused: "budget" });
      return noMoney;
    }
  } catch (e) {
    await book(0, 0, true, { refused: "unknown" }).catch(() => undefined);
    throw e;
  }
  return {
    id,
    test,
    firstSeconds,
    book,
    began: (pid) => inTurn(async () => (named = await save({ pid, began: Date.now() }))),
    alive: (used) => (closed ? Promise.resolve(true) : inTurn(() => save({ used }))),
  };
}
