// Live voice: limits and provider prices. Pure and client-safe.
//
// Two engines speak to the same page (start-call.server.ts):
//   "gateway"  GPT-Live through the Lovable AI Gateway, billed per connected second
//   "direct"   GPT-Realtime mini at OpenAI, billed per token
// Prices: https://developers.openai.com/api/docs/pricing (read 2026-12-25). That the gateway passes
// the provider's price on is its own statement and not confirmed.

export type LiveEngine = "gateway" | "direct";

/**
 * Voice minutes: PROPOSED numbers, one each; the owner approves them. Separate from the AI
 * allowance: talking does not use up typed coaching.
 *   free     in the one 24-hour free access period of an account
 *   premium  in any 30 days; testers have these too, and the dollar for all tests on top of it
 */
export const VOICE_MINUTES = { free: 10, premium: 30 } as const;

export const LIVE_LIMITS = {
  /** With less than this left no call is started. */
  SHORTEST_CALL_SECONDS: 15,
  /** Time is booked in blocks of this length, each before it begins. */
  BLOCK_SECONDS: 60,
  /** The next block is booked this long before the current one ends. */
  RESERVE_AHEAD_SECONDS: 10,
  /** The provider has this long to accept a call; less than the page waits (live-client.ts). */
  CONNECT_SECONDS: 11,
  /** A call that has not begun after this long is ended. */
  START_SECONDS: 20,
  /** What one call may cost, by the provider's own count or the clock: a test, and a customer's longest talk. */
  MAX_CALL_USD: { test: 0.25, customer: 0.6 },
  /** A customer's call that costs more than this uses up more minutes, so the plan also limits the money. */
  FAIR_USD_PER_MINUTE: 0.1,
  /** The most a minute of the "direct" engine can cost before its next report of tokens. */
  DIRECT_BLOCK_USD: 0.12,
  /** Ending a call can take the "gateway" engine this long, and it is billed until then. */
  CLOSING_SECONDS: 15,
  /** Longest single call. */
  MAX_CALL_SECONDS: 15 * 60,
  /** Nobody has spoken for this long: the call ends (silence is billed by the "gateway" engine). */
  IDLE_SECONDS: 25,
  /** How long speech takes, on the slow side. */
  MS_PER_CHARACTER: 80,
  /** When the minutes run out in the middle of an answer, it may go on for at most this long. */
  FINISH_ANSWER_SECONDS: 20,
  /** The gateway ends a call whose heartbeats stop. */
  HEARTBEAT_SECONDS: 10,
} as const;

export const GPT_LIVE_USD_PER_MINUTE = 0.05;

/** Counted for a call that was made and in which nobody could be heard; more than it can have cost. */
export const UNHEARD_USD = 0.03;
/** More than one answer costs that was begun and cut off before anything of it was reported. */
export const UNSEEN_ANSWER_USD = 0.05;

/** USD per million tokens, gpt-realtime-2.1-mini, and its transcription per minute of speech. */
export const REALTIME_MINI_USD_PER_M = {
  audioIn: 10,
  audioCached: 0.3,
  audioOut: 20,
  textIn: 0.6,
  textCached: 0.06,
  textOut: 2.4,
} as const;

/**
 * For the text of what the user says ("direct" engine): gpt-transcribe, which takes over in February
 * 2027 (realtime-control.server.ts); gpt-4o-mini-transcribe until then costs 0.003.
 */
export const TRANSCRIPTION_USD_PER_MINUTE = 0.0045;

type Details = { text_tokens?: number; audio_tokens?: number };
export type RealtimeUsage = {
  input_token_details?: Details & { cached_tokens_details?: Details };
  output_token_details?: Details;
};

/** What one `response.done` cost, from the provider's own token counts. */
export function realtimeUsd(u: RealtimeUsage): number {
  const p = REALTIME_MINI_USD_PER_M;
  const i = u.input_token_details ?? {};
  const c = i.cached_tokens_details ?? {};
  const o = u.output_token_details ?? {};
  const n = (x?: number) => x ?? 0;
  return (
    ((n(i.audio_tokens) - n(c.audio_tokens)) * p.audioIn +
      n(c.audio_tokens) * p.audioCached +
      (n(i.text_tokens) - n(c.text_tokens)) * p.textIn +
      n(c.text_tokens) * p.textCached +
      n(o.audio_tokens) * p.audioOut +
      n(o.text_tokens) * p.textOut) /
    1_000_000
  );
}
