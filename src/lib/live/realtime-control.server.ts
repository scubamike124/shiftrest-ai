/**
 * The "direct" engine: GPT-Realtime mini at OpenAI. The server starts the call with its own key,
 * attaches a control connection to it, and presents it with the events of the gateway engine, so
 * that live-call.server.ts and the page know only one protocol. SERVER ONLY.
 * https://developers.openai.com/api/docs/guides/voice-server-controls
 */
import type { LiveControl } from "./live-call.server";

export const REALTIME_MODEL = "gpt-realtime-2.1-mini";
/** The same words as in the chat (reply-guard.ts). */
const CUT_LINE = "I had to stop there. Ask me to go on.";
/**
 * OpenAI switches gpt-4o-mini-transcribe off on 26 February 2027; its successor in a session that
 * finds the pauses itself is gpt-transcribe (gpt-live-transcribe cannot do that).
 */
const TRANSCRIBE = { now: "gpt-4o-mini-transcribe", next: "gpt-transcribe" };
const transcriber = () => (Date.now() < Date.UTC(2027, 1, 25) ? TRANSCRIBE.now : TRANSCRIBE.next);
const API = `${process.env.OPENAI_BASE_URL ?? "https://api.openai.com/v1"}/realtime`;

export class RealtimeStartError extends Error {
  constructor(
    readonly code: string,
    readonly httpStatus: number | null,
    readonly remoteMessage?: string,
    /**
     * Has the service made a call? "no": it has refused (4xx), or was never asked. "ended": it had, and has
     * confirmed that it is hung up. "unknown": it may have made one that nobody can name.
     */
    readonly ran: "no" | "ended" | "unknown" = httpStatus !== null &&
    httpStatus >= 400 &&
    httpStatus < 500
      ? "no"
      : "unknown",
  ) {
    super(code);
    this.name = "RealtimeStartError";
  }
}

type Socket = {
  send(data: string): void;
  close(): void;
  listen(type: "message" | "close" | "error", handler: (data?: unknown) => void): void;
};

/** On Cloudflare a WebSocket is opened with fetch; elsewhere (preview, tests) with `ws`. */
export async function openSocket(url: string, headers: Record<string, string>): Promise<Socket> {
  if ("WebSocketPair" in globalThis) {
    const res = (await fetch(url, {
      headers: { ...headers, Upgrade: "websocket" },
    })) as Response & {
      webSocket?: WebSocket & { accept(): void };
    };
    const ws = res.webSocket;
    if (res.status !== 101 || !ws) throw new RealtimeStartError("control_refused", res.status);
    ws.accept();
    return {
      send: (d) => ws.send(d),
      close: () => ws.close(1000),
      listen: (type, h) => ws.addEventListener(type, (e) => h((e as MessageEvent).data)),
    };
  }
  const { WebSocket: Ws } = await import("ws");
  const ws = new Ws(url.replace(/^http/, "ws"), { headers, handshakeTimeout: 10_000 });
  await new Promise<void>((resolve, reject) => {
    ws.once("open", () => resolve());
    ws.once("error", () => reject(new RealtimeStartError("control_failed", null)));
  });
  return {
    send: (d) => ws.send(d),
    close: () => ws.close(1000),
    listen: (type, h) =>
      void ws.on(type, (d: unknown) => h(type === "message" ? String(d) : undefined)),
  };
}

type Event = {
  type?: string;
  delta?: string;
  transcript?: string;
  item_id?: string;
  item?: { id?: string; content?: { text?: string }[] };
  usage?: unknown;
  error?: { code?: string; type?: string };
  response?: {
    status?: string;
    status_details?: { reason?: string };
    metadata?: { line?: string } | null;
    usage?: unknown;
  };
};

/** OpenAI Realtime events in the words of the gateway engine; [] for the ones nobody needs. */
export function translate(e: Event, heard: Set<string>): Record<string, unknown>[] {
  switch (e.type) {
    case "session.created":
      return [{ type: "session.started" }];
    case "conversation.item.input_audio_transcription.delta":
      if (e.item_id) heard.add(e.item_id);
      return [{ type: "session.input_transcript.delta", delta: e.delta }];
    case "conversation.item.input_audio_transcription.completed":
      // Some transcription models send no pieces, only the whole text.
      return [
        ...(e.item_id && heard.has(e.item_id)
          ? []
          : [{ type: "session.input_transcript.delta", delta: e.transcript }]),
        ...(e.usage ? [{ type: "usage", usage: { transcription: e.usage } }] : []),
      ];
    // Typed by the user in the page during the talk (LiveClient.say); the service names it more than once.
    case "conversation.item.created":
    case "conversation.item.added":
    case "conversation.item.done": {
      const id = e.item?.id;
      const text = e.item?.content?.[0]?.text;
      if (!id?.startsWith("typed_") || !text || heard.has(id)) return [];
      heard.add(id);
      return [{ type: "session.input_transcript.delta", delta: text, typed: true }];
    }
    case "response.output_audio_transcript.delta":
      return [{ type: "session.output_transcript.delta", delta: e.delta }];
    case "response.done":
      return [
        { type: "usage", usage: { status: e.response?.status, ...(e.response?.usage as object) } },
      ];
    case "error":
      return [{ type: "error", error: e.error }];
    default:
      return [];
  }
}

const HANGUP_WAITS_MS = [0, 300, 1500];
/**
 * Ends a call by its id; any server can, not only the one that has started it. Tried again a few times when
 * the service cannot be reached; a call it does not know (any more) is over. True when that is certain.
 */
export async function hangUpRealtime(apiKey: string, callId: string): Promise<boolean> {
  for (const wait of HANGUP_WAITS_MS) {
    if (wait) await new Promise((r) => setTimeout(r, wait));
    try {
      const { ok, status } = await fetch(`${API}/calls/${callId}/hangup`, {
        method: "POST",
        headers: { Authorization: `Bearer ${apiKey}` },
        signal: AbortSignal.timeout(8000),
      });
      if (ok || status === 404 || status === 410) return true;
      console.error("[live] hangup refused", status);
    } catch {
      console.error("[live] hangup failed");
    }
  }
  return false;
}

/** After a cancel the service gets this long to name a call it has just made, so that it can be hung up. */
const LAST_WORD_MS = 3000;

function refusedStart(status: number, text: string) {
  let err: { code?: string; type?: string; message?: string } = {};
  try {
    err = (JSON.parse(text) as { error?: typeof err }).error ?? {};
  } catch {
    /* not JSON */
  }
  return new RealtimeStartError(err.code ?? err.type ?? "start_refused", status, err.message);
}

export async function connectRealtime(opts: {
  apiKey: string;
  sdp: string;
  instructions: string;
  voice: string;
  input: { role: "user" | "assistant"; content: string }[];
  safetyId: string;
  /** Given up by the page or by the server. A call that is made all the same is hung up here. */
  signal?: AbortSignal;
}): Promise<LiveControl> {
  const headers = {
    Authorization: `Bearer ${opts.apiKey}`,
    "OpenAI-Safety-Identifier": opts.safetyId,
  };
  const session = {
    type: "realtime",
    model: REALTIME_MODEL,
    instructions: opts.instructions,
    // One second of speech is 20 tokens, and the model's thinking counts too: with 600 a long
    // answer broke off in the middle. This is the emergency stop (about a minute, 3 cents).
    max_output_tokens: 1600,
    reasoning: { effort: "minimal" },
    audio: {
      input: {
        noise_reduction: { type: "near_field" },
        transcription: { model: transcriber() },
        turn_detection: {
          type: "semantic_vad",
          // Answers after at most 2 s of silence ("auto" waits up to 4).
          eagerness: "high",
          create_response: true,
          interrupt_response: true,
        },
      },
      output: { voice: opts.voice },
    },
    // Cost: the history that is sent again with every answer is capped, and cut in large steps
    // so that what stays is still in the provider's cache.
    truncation: {
      type: "retention_ratio",
      retention_ratio: 0.6,
      token_limits: { post_instructions: 2500 },
    },
  };
  const cancelled = () => !!opts.signal?.aborted;
  const stop = new AbortController();
  opts.signal?.addEventListener("abort", () => setTimeout(() => stop.abort(), LAST_WORD_MS));
  const create = async (s: object) => {
    if (cancelled()) throw new RealtimeStartError("cancelled", null, undefined, "no");
    const form = new FormData();
    form.set("sdp", opts.sdp);
    form.set("session", JSON.stringify(s));
    try {
      return await fetch(`${API}/calls`, {
        method: "POST",
        headers,
        body: form,
        signal: stop.signal,
      });
    } catch {
      throw new RealtimeStartError(cancelled() ? "cancelled" : "network_error", null);
    }
  };
  // For the answer and its body together.
  const tooLong = setTimeout(() => stop.abort(), 15_000);
  try {
    return await take();
  } finally {
    clearTimeout(tooLong);
  }

  async function take(): Promise<LiveControl> {
    let res = await create(session);
    // The hint to think little is optional: a model that does not know it must not refuse the call.
    if (res.status === 400) {
      const text = await res.text().catch(() => "");
      if (!/reasoning/i.test(text)) throw refusedStart(400, text);
      res = await create({ ...session, reasoning: undefined });
    }
    if (!res.ok) throw refusedStart(res.status, await res.text().catch(() => ""));
    // The name of the call first: whatever happens from here on, it can be hung up.
    const callId = res.headers.get("location")?.split("/").pop() ?? "";
    if (!callId.startsWith("rtc_")) throw new RealtimeStartError("no_call_id", res.status);
    /** Once, whoever asks for it and however the events have ended. */
    let ended: Promise<boolean> | null = null;
    const hangup = () => (ended ??= hangUpRealtime(opts.apiKey, callId));
    const text = await res.text().catch(() => null);
    if (!text || cancelled()) {
      const code = cancelled() ? "cancelled" : "answer_lost";
      throw new RealtimeStartError(code, null, undefined, (await hangup()) ? "ended" : "unknown");
    }

    let socket: Socket | null = null;
    const queue: Record<string, unknown>[] = [];
    const heard = new Set<string>();
    /** No more events come. That does not mean that the call is over: `hangup` ends it. */
    let over = false;
    let wake: () => void = () => {};
    const push = (events: Record<string, unknown>[]) => {
      queue.push(...events);
      wake();
    };
    const finish = () => {
      over = true;
      wake();
    };
    const shut = () => {
      try {
        socket?.close();
      } catch {
        /* closed already */
      }
    };
    // The page gets the answer at once and connects its sound while the control connection is being opened.
    // It sends no word before `session.started`, which is said only when this server has the call in hand.
    void openSocket(`${API}?call_id=${callId}`, headers)
      .then((s) => {
        socket = s;
        if (ended) return shut();
        s.listen("message", (data) => {
          let e: Event;
          try {
            e = JSON.parse(String(data)) as Event;
          } catch {
            return; // not an event
          }
          push(translate(e, heard));
          const r = e.response;
          if (e.type !== "response.done" || r?.metadata?.line) return;
          if (r?.status !== "incomplete" || r.status_details?.reason !== "max_output_tokens")
            return;
          // The answer has reached its limit in the middle of a sentence: never without a word about it.
          // Without the conversation as input this costs next to nothing.
          push([{ type: "session.output_transcript.delta", delta: "… " }]);
          try {
            s.send(
              JSON.stringify({
                type: "response.create",
                response: {
                  instructions: `Say exactly this and nothing else: "${CUT_LINE}"`,
                  input: [],
                  max_output_tokens: 300,
                  metadata: { line: "cut" },
                },
              }),
            );
          } catch {
            /* the call has just ended */
          }
        });
        // A call this server does not control any more must not go on.
        const lost = () => {
          finish();
          void hangup();
        };
        s.listen("close", lost);
        s.listen("error", lost);
        for (const m of opts.input)
          s.send(
            JSON.stringify({
              type: "conversation.item.create",
              item: {
                type: "message",
                role: m.role,
                content: [
                  { type: m.role === "user" ? "input_text" : "output_text", text: m.content },
                ],
              },
            }),
          );
        // Attached after the call exists, so `session.created` may have been sent before.
        push([{ type: "session.started" }]);
      })
      .catch(async (e: RealtimeStartError) => {
        console.error("[live] no control of the call", e.code, e.httpStatus);
        await hangup(); // a call this server cannot control must not go on
        shut();
        finish();
      });

    return {
      created: { session: { id: callId }, transport: { sdp: text } },
      // Nothing of the gateway's own commands exists here (heartbeats, delegation).
      async send() {},
      async close() {
        const sure = await hangup();
        shut();
        finish();
        return sure;
      },
      async *[Symbol.asyncIterator]() {
        for (;;) {
          const e = queue.shift();
          if (e) yield e;
          else if (over) return;
          else await new Promise<void>((r) => (wake = r));
        }
      },
    };
  }
}
