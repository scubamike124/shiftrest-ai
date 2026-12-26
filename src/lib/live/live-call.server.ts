/**
 * One live voice call. SERVER ONLY.
 *
 * The browser's audio goes straight to the voice model over WebRTC. This server starts the call,
 * holds its control connection for as long as it lasts, and is the only one that can: it books
 * the voice minutes by its own clock, ends the call when the minutes, the time or the user ends it,
 * watches the transcript for a crisis message, answers the model's requests for the coach, and
 * passes the transcript on to the page. Everything it needs is passed in, so tests can run it with
 * stand-ins.
 */
import { hasCrisisCue, withoutCrisisTurns } from "@/lib/safety/crisis-cues";
import { LIVE_LIMITS } from "./live-pricing";

export type LiveTurn = { role: "user" | "assistant"; content: string };

/**
 * The control connection: connectLive of @lovable.dev/ai-gateway, the direct one
 * (realtime-control.server.ts, which speaks the same events), or a stand-in.
 */
export type LiveControl = {
  created: { session: { id: string }; transport: { sdp: string } };
  send(event: Record<string, unknown>): Promise<void>;
  /** False when it is not certain that the call is over (the direct engine knows it). */
  close(): Promise<boolean | void>;
} & AsyncIterable<unknown>;

export type LiveEndReason =
  | "user" // the page closed the call or went away
  | "minutes" // the plan's voice minutes are used up
  | "budget" // the money for all tests is used up
  | "off" // the money for all customers' talks of the day is used up
  | "access" // the free 24 hours (or Premium) ended during the call
  | "idle"
  | "time_limit"
  | "crisis"
  | "consent"
  | "elsewhere" // the page has closed it already, or the account talks in a newer call
  | "provider"; // the voice service ended it or failed

/** What the page receives, one JSON object per line. */
export type LivePageEvent =
  /** `ms`: how long the steps of the start took. */
  | { t: "answer"; sdp: string; ms?: Record<string, number> }
  | { t: "ready" }
  | { t: "text"; who: "user" | "assistant"; d: string; from: number | null; typed?: true }
  | { t: "alive" }
  /** The current answer may finish; the page then ends the call with this reason. */
  | { t: "closing"; reason: LiveEndReason }
  | { t: "crisis" }
  /** Testers only: what the call used, by the provider's own count. */
  | { t: "usage"; engine: string; seconds: number; usd: number | null; raw: unknown[] }
  | { t: "end"; reason: LiveEndReason };

export type LiveCallDeps = {
  control: LiveControl;
  /** Seconds booked before the call was started. */
  firstSeconds: number;
  /** What is left on the plan besides everything booked; asked shortly before a block ends. */
  timeLeft(): Promise<{ seconds: number; limit: "minutes" | "access" }>;
  /**
   * Save the call's time, in seconds from its start: each block before it begins, and with `over` the
   * connected time at the end (0 when it never connected). When a block cannot be saved the call ends.
   */
  book(
    seconds: number,
    over: boolean,
    reason?: LiveEndReason,
  ): Promise<"saved" | "budget" | "off" | "ended">;
  /** A sign of life for the books; false when the call has been ended there from outside. */
  alive?(): Promise<boolean>;
  /** The call has reached its limit in money. */
  tooExpensive?(): boolean;
  /** Returns false once the page is gone. */
  emit(event: LivePageEvent): boolean;
  /** Aborted when the page goes away. */
  gone: AbortSignal;
  /** The coach's answer to what was said so far; null when it has none. */
  coach?(turns: LiveTurn[]): Promise<string | null>;
  /** Provider usage events, for the cost figures. */
  onUsage?(usage: unknown): void;
  /** Still allowed to share data with AI providers? Asked once per block. */
  consent?(): Promise<boolean>;
  now?: () => number;
  setInterval?: (fn: () => void, ms: number) => unknown;
  clearInterval?: (h: unknown) => void;
};

export type LiveCallResult = { seconds: number; reason: LiveEndReason; turns: LiveTurn[] };

type AnyEvent = {
  type?: string;
  delta?: unknown;
  start_ms?: unknown;
  typed?: unknown;
  delegation?: { id?: unknown; target?: unknown };
};

export async function runLiveCall(deps: LiveCallDeps): Promise<LiveCallResult> {
  const { control, emit } = deps;
  const now = deps.now ?? Date.now;
  const every = deps.setInterval ?? ((fn, ms) => setInterval(fn, ms));
  const stopEvery =
    deps.clearInterval ?? ((h) => clearInterval(h as ReturnType<typeof setInterval>));

  const turns: LiveTurn[] = [];
  let startedAt: number | null = null; // the server's clock starts with the call, not with the request
  const createdAt = now();
  /** Until when somebody speaks, as far as is known. */
  let lastSpeechAt = now();
  let lastBeatAt = now();
  let reason: LiveEndReason | null = null;
  let closingAt: { at: number; why: LiveEndReason } | null = null;
  let blockStart = 0; // seconds into the call
  let blockSeconds = Math.min(LIVE_LIMITS.BLOCK_SECONDS, deps.firstSeconds);
  let next: number | null = null; // seconds granted for the next block
  let limit: "minutes" | "budget" | "off" | "access" = "minutes"; // what ends the call when none are
  let settled: { seconds: number; saved: Promise<void> } | null = null;
  let work: Promise<void> = Promise.resolve();

  const elapsed = () => (startedAt === null ? 0 : (now() - startedAt) / 1000);
  /** The call at the provider is ended in any case, also when only its control connection has. */
  let closed: Promise<unknown> | null = null;
  const close = () => (closed ??= control.close().catch(() => undefined));
  const end = (why: LiveEndReason) => {
    if (reason !== null) return;
    reason = why;
    void settle();
    void close();
  };
  /** Once, as soon as the call is ending: closing can take long, and the next call must not wait for it. */
  const settle = () => {
    if (!settled) {
      const seconds = elapsed();
      settled = {
        seconds,
        saved: deps
          .book(seconds, true, reason ?? "provider")
          .then(() => undefined)
          .catch((e) => console.error("[live] the end was not saved; the booked time stays", e)),
      };
    }
    return settled;
  };

  const tick = async () => {
    if (reason !== null) return;
    if (!emit({ t: "alive" })) return end("user");
    if (now() - lastBeatAt >= LIVE_LIMITS.HEARTBEAT_SECONDS * 1000) {
      lastBeatAt = now();
      // The page's own connection stands for the browser: it closes it when its media stops.
      void control.send({ type: "gateway.heartbeat" }).catch(() => undefined);
      if ((await deps.alive?.().catch(() => true)) === false) return end("elsewhere");
    }
    if (startedAt === null) {
      // Nobody can talk in a call that does not begin, but it may cost money.
      if (now() - createdAt >= LIVE_LIMITS.START_SECONDS * 1000) end("provider");
      return;
    }
    const t = elapsed();
    if (closingAt) {
      // The page closes the call when the answer has been heard; this is for one that does not.
      if (now() - closingAt.at >= LIVE_LIMITS.FINISH_ANSWER_SECONDS * 1000) end(closingAt.why);
      return;
    }
    const wrapUp = (why: LiveEndReason) => {
      closingAt = { at: now(), why };
      emit({ t: "closing", reason: why });
    };
    if (t >= LIVE_LIMITS.MAX_CALL_SECONDS || deps.tooExpensive?.()) return wrapUp("time_limit");
    if (now() - lastSpeechAt >= LIVE_LIMITS.IDLE_SECONDS * 1000) return end("idle");
    const blockEnd = blockStart + blockSeconds;
    if (next === null && t >= blockEnd - LIVE_LIMITS.RESERVE_AHEAD_SECONDS) {
      try {
        if (deps.consent && !(await deps.consent())) return end("consent");
        const left = await deps.timeLeft();
        // Access ends by the clock, so the rest of the current block comes off it.
        const rest = left.limit === "access" ? Math.max(0, blockEnd - elapsed()) : 0;
        next = Math.max(0, Math.min(LIVE_LIMITS.BLOCK_SECONDS, left.seconds - rest));
        limit = left.limit;
      } catch {
        next = 0; // cannot be checked: the call ends with the block that was booked
      }
      if (next > 0 && reason === null) {
        try {
          const answer = await deps.book(blockEnd + next, false);
          if (answer === "ended") return end("elsewhere");
          if (answer === "budget" || answer === "off") {
            next = 0;
            limit = answer;
          }
        } catch {
          console.error("[live] the next block could not be saved; the call ends");
          return end("provider");
        }
      }
    }
    if (reason === null && elapsed() >= blockEnd) {
      if (!next) return wrapUp(limit);
      blockStart = blockEnd;
      blockSeconds = next;
      next = null;
    }
  };

  const say = (who: LiveTurn["role"], delta: string, from: number | null, typed = false) => {
    // The text of an answer is there long before its sound has been played.
    lastSpeechAt =
      who === "assistant"
        ? Math.max(lastSpeechAt, now()) + delta.length * LIVE_LIMITS.MS_PER_CHARACTER
        : now();
    const last = turns[turns.length - 1];
    if (last && last.role === who) last.content += typed ? `\n${delta}` : delta;
    else turns.push({ role: who, content: delta });
    if (who === "user") {
      // The last two user turns together: a sentence can be split by a short "mm-hm".
      const said = turns.filter((t) => t.role === "user").slice(-2);
      if (
        hasCrisisCue(said.at(-1)?.content) ||
        hasCrisisCue(said.map((t) => t.content).join(" "))
      ) {
        // Same rule as in the chat: the message gets the card and the fixed caring reply on the
        // device, never an AI answer. The call ends here.
        emit({ t: "crisis" });
        return end("crisis");
      }
    }
    emit({ t: "text", who, d: delta, from, ...(typed ? { typed } : {}) });
  };

  const delegate = async (id: string) => {
    let answer: string | null = null;
    try {
      answer = deps.coach ? await deps.coach(withoutCrisisTurns(turns)) : null;
    } catch (e) {
      console.error("[live] coach failed", e instanceof Error ? e.message : String(e));
    }
    if (reason !== null) return;
    await control
      .send(
        answer
          ? {
              type: "session.commentary.append",
              event_id: `coach_${id}`,
              delegation_id: id,
              content: answer.slice(0, 1600),
            }
          : {
              type: "session.thinking.append",
              event_id: `coach_${id}`,
              delegation_id: id,
              content:
                "Nothing more is available. Answer briefly from what you already know, or ask one short question.",
            },
      )
      .catch(() => undefined);
  };

  const onGone = () => end("user");
  deps.gone.addEventListener("abort", onGone, { once: true });
  const timer = every(() => {
    work = work.then(tick).catch((e) => console.error("[live] tick failed", e));
  }, 1000);

  emit({ t: "answer", sdp: control.created.transport.sdp });
  if (deps.gone.aborted) end("user");
  try {
    for await (const raw of control) {
      const e = raw as AnyEvent;
      if (e.type === "session.started") {
        startedAt ??= now();
        lastSpeechAt = now();
        emit({ t: "ready" });
      } else if (
        e.type === "session.input_transcript.delta" ||
        e.type === "session.output_transcript.delta"
      ) {
        if (reason === null && typeof e.delta === "string")
          say(
            e.type === "session.input_transcript.delta" ? "user" : "assistant",
            e.delta,
            typeof e.start_ms === "number" ? e.start_ms : null,
            e.typed === true,
          );
      } else if (e.type === "session.delegation.created" && e.delegation?.target !== "responses") {
        if (typeof e.delegation?.id === "string") void delegate(e.delegation.id);
      } else if (e.type === "usage" || e.type === "session.closed") {
        deps.onUsage?.((raw as { usage?: unknown }).usage);
      } else if (
        e.type === "error" ||
        e.type === "gateway.error" ||
        e.type === "gateway.session.closing"
      ) {
        // Codes only: an error can quote what was said.
        const err = (raw as { error?: { code?: unknown; type?: unknown } }).error;
        console.error("[live]", e.type, String(err?.code ?? err?.type ?? ""));
      }
    }
  } catch (e) {
    if (reason === null)
      console.error("[live] connection failed", e instanceof Error ? e.name : "");
  } finally {
    reason ??= "provider";
    stopEvery(timer);
    deps.gone.removeEventListener("abort", onGone);
    // A block that is being saved right now must not be written after the end.
    await work.catch(() => undefined);
    await settle().saved;
    emit({ t: "end", reason });
    await close();
  }
  return {
    seconds: settle().seconds,
    reason: reason ?? "provider",
    turns: withoutCrisisTurns(turns),
  };
}
