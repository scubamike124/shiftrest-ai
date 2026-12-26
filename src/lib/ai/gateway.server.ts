/**
 * Server-only Lovable AI Gateway helpers.
 * Centralises every model call so logging, budget checks, and error mapping
 * happen in exactly one place (Bundle 1 — Smart AI Foundation).
 */

import {
  askOpenAI,
  DIRECT_CHAT_MODEL,
  DIRECT_CHAT_TOKENS,
  DIRECT_USD,
  gatewayOrDirect,
} from "./direct.server";
import { PROVIDER_BUSY_MESSAGE, PROVIDER_UNAVAILABLE_MESSAGE } from "./refusal";

const GATEWAY_URL = "https://ai.gateway.lovable.dev/v1/chat/completions";
export const DEFAULT_CHAT_MODEL = "google/gemini-3-flash-preview";
export const FAST_MODEL = "google/gemini-3.1-flash-lite";

export type ChatMsg = { role: "system" | "user" | "assistant"; content: string };

export type GatewayError = {
  status: number;
  message: string;
};

export class AIError extends Error {
  /**
   * For an upstream failure this is the PROVIDER's status (used for owner
   * alerts and logs). It must never be sent to the browser as-is: a provider
   * 429 is not the user's limit. Routes answer with providerFailureResponse().
   */
  status: number;
  /** True when the AI provider / gateway (not RestPilot, not the user) failed. */
  upstream: boolean;
  /** The provider's own error text (server-side only, never sent to a browser). */
  detail: string;
  constructor(status: number, message: string, opts?: { upstream?: boolean; detail?: string }) {
    super(message);
    this.status = status;
    this.upstream = opts?.upstream === true;
    this.detail = opts?.detail ?? "";
    this.name = "AIError";
  }
}

function apiKey(): string {
  const k = process.env.LOVABLE_API_KEY;
  if (!k) throw new AIError(500, "AI not configured");
  return k;
}

export function mapUpstreamError(status: number): string {
  // The provider's rate limit, not the user's: say so, so nobody reads it as
  // their own allowance.
  if (status === 429) return PROVIDER_BUSY_MESSAGE;
  // User-safe wording only. The operator detail (provider credits exhausted)
  // is delivered via notifyOwnerAsync + server logs, never to the client.
  if (status === 402) return "AI is temporarily unavailable. Please try again later.";
  return "AI request failed.";
}

/**
 * One call to the gateway. A network failure or a non-2xx answer becomes an
 * AIError flagged `upstream`, carrying the provider's status for alerts only.
 */
async function gatewayFetch(body: Record<string, unknown>, userId?: string): Promise<Response> {
  const key = apiKey();
  let res: Response;
  try {
    const ask = (signal?: AbortSignal) =>
      fetch(GATEWAY_URL, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${key}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(body),
        signal,
      });
    if (userId) {
      // The same messages, so also the same safety rules, go to OpenAI when the gateway is down.
      // It is told not to think first, and its limit has another name; the temperature stays out,
      // because OpenAI refuses it for some models that can think.
      const { reasoning_effort: _hint, max_tokens, temperature: _t, ...same } = body;
      const limit = typeof max_tokens === "number" ? max_tokens : DIRECT_CHAT_TOKENS;
      const answer = await gatewayOrDirect(ask, {
        userId,
        service: "ai",
        model: DIRECT_CHAT_MODEL,
        usd: DIRECT_USD.chat(JSON.stringify(body.messages).length, limit),
        direct: askOpenAI(
          "/chat/completions",
          JSON.stringify({
            ...same,
            model: DIRECT_CHAT_MODEL,
            max_completion_tokens: limit,
            reasoning_effort: "none",
          }),
        ),
        // A stream begins at once; a whole answer may take its time.
        gatewayMs: body.stream ? 12_000 : 45_000,
      });
      res = answer.res;
    } else res = await ask();
  } catch (e) {
    console.error("[ai-gateway] network error", e instanceof Error ? e.message : String(e));
    throw new AIError(503, PROVIDER_UNAVAILABLE_MESSAGE, { upstream: true });
  }
  if (!res.ok) {
    const detail = (await res.text().catch(() => "")).slice(0, 500);
    throw new AIError(res.status, mapUpstreamError(res.status), { upstream: true, detail });
  }
  return res;
}

/** Non-streaming JSON completion. Returns the assistant text. */
export async function chatJSON(opts: {
  model?: string;
  messages: ChatMsg[];
  temperature?: number;
  jsonMode?: boolean;
  /** Who asks. Without it there is no way around a gateway that is down. */
  userId?: string;
}): Promise<{ text: string; promptTokens: number; completionTokens: number }> {
  const body: Record<string, unknown> = {
    model: opts.model ?? DEFAULT_CHAT_MODEL,
    messages: opts.messages,
  };
  if (opts.temperature !== undefined) body.temperature = opts.temperature;
  if (opts.jsonMode) body.response_format = { type: "json_object" };

  const res = await gatewayFetch(body, opts.userId);

  const data = (await res.json()) as {
    choices?: { message?: { content?: string } }[];
    usage?: { prompt_tokens?: number; completion_tokens?: number };
  };
  return {
    text: data.choices?.[0]?.message?.content?.trim() ?? "",
    promptTokens: data.usage?.prompt_tokens ?? 0,
    completionTokens: data.usage?.completion_tokens ?? 0,
  };
}

/**
 * Models whose gateway answer showed it does not take `reasoning_effort`, with the
 * time the note expires. A rejected optional field must not cost every spoken turn
 * an extra round trip, but the note is per model and temporary: a gateway that
 * later accepts the field (or another model) is asked again.
 */
export const REASONING_REJECT_TTL_MS = 10 * 60_000;
const reasoningRejectedUntil = new Map<string, number>();
const reasoningRejected = (model: string) => (reasoningRejectedUntil.get(model) ?? 0) > Date.now();
/** Test hook. */
export function resetReasoningEffortLatch(): void {
  reasoningRejectedUntil.clear();
}

/**
 * Streaming SSE passthrough. Returns the upstream Response for piping.
 *
 * `reasoningEffort` asks a thinking model to think less before it speaks: a
 * spoken 1-2 sentence answer does not need a long hidden deliberation, and the
 * first word cannot start before it ends. It is an optional hint: a gateway
 * that rejects it (or any other optional field) is retried once without them.
 */
export async function chatStream(opts: {
  model?: string;
  messages: ChatMsg[];
  temperature?: number;
  maxTokens?: number;
  reasoningEffort?: "low";
  userId?: string;
}): Promise<Response> {
  const body: Record<string, unknown> = {
    model: opts.model ?? DEFAULT_CHAT_MODEL,
    messages: opts.messages,
    temperature: opts.temperature,
    ...(opts.maxTokens ? { max_tokens: opts.maxTokens } : {}),
    stream: true,
  };
  const model = String(body.model);
  const withReasoning = opts.reasoningEffort !== undefined && !reasoningRejected(model);
  try {
    // OpenAI-compatible: ask for a final usage frame so the turn is logged
    // with the provider's numbers. Streams only; chatJSON already returns usage.
    return await gatewayFetch(
      {
        ...body,
        stream_options: { include_usage: true },
        ...(withReasoning ? { reasoning_effort: opts.reasoningEffort } : {}),
      },
      opts.userId,
    );
  } catch (e) {
    // A gateway that rejects stream_options (or reasoning_effort) must not break
    // every reply. Only a 400/422 answer (no stream body was returned, so nothing
    // was delivered and the rejected request was never answered) is retried,
    // once, without the optional fields. Usage for that turn then comes from the
    // route's estimate.
    if (e instanceof AIError && e.upstream && (e.status === 400 || e.status === 422)) {
      console.warn(
        `[ai-gateway] ${e.status} on optional stream fields; retrying once without them`,
      );
      const res = await gatewayFetch(body, opts.userId);
      // Remember it only when the gateway's own error names the field: a 400 about
      // stream_options (or anything else) says nothing about reasoning_effort.
      if (withReasoning && /reasoning/i.test(e.detail)) {
        reasoningRejectedUntil.set(model, Date.now() + REASONING_REJECT_TTL_MS);
      }
      return res;
    }
    throw e;
  }
}
