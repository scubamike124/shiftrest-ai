/** Starts a call with either voice engine and presents both the same way. SERVER ONLY. */
import type { LiveControl, LivePageEvent } from "./live-call.server";
import type { LiveEngine } from "./live-pricing";
import { connectRealtime, hangUpRealtime, REALTIME_MODEL } from "./realtime-control.server";

/** Default live model named by Lovable's documentation; not yet confirmed by a real call. */
export const GPT_LIVE_MODEL = "openai/gpt-live-1.1";
export const engineModel = (e: LiveEngine) => (e === "direct" ? REALTIME_MODEL : GPT_LIVE_MODEL);

/** The key of an engine, or null when it is not set on this server. */
export const engineKey = (e: LiveEngine): string | null =>
  (e === "direct"
    ? process.env.OPENAI_REALTIME_API_KEY || process.env.OPENAI_API_KEY
    : process.env.LOVABLE_API_KEY) || null;

/**
 * Ends a call at the provider from outside. The gateway offers no such command: it ends a call by itself
 * when the server's heartbeats stop.
 */
export async function hangUp(engine: LiveEngine, pid: string): Promise<void> {
  const key = engineKey(engine);
  if (engine === "direct" && key) await hangUpRealtime(key, pid);
}

export type StartOptions = {
  apiKey: string;
  sdp: string;
  instructions: string;
  input: { role: "user" | "assistant"; content: string }[];
  voice: string;
  /** A hash that names the caller to the provider's abuse protection, never the account id. */
  safetyId: string;
  /** Gives up a start that takes too long. Not to be used once the call has begun: it ends it. */
  signal?: AbortSignal;
};

export async function connectEngine(engine: LiveEngine, o: StartOptions): Promise<LiveControl> {
  if (engine === "direct") return connectRealtime(o);
  const { connectLive } = await import("@lovable.dev/ai-gateway");
  return (await connectLive(
    {
      type: "session.start",
      session: {
        model: GPT_LIVE_MODEL,
        instructions: o.instructions,
        input: o.input.map((m) => ({
          type: "message",
          role: m.role,
          content: [{ type: m.role === "user" ? "input_text" : "output_text", text: m.content }],
        })),
        audio: { output: { voice: o.voice } },
        delegation: { type: "client" },
      },
      transport: { type: "webrtc", sdp: o.sdp },
    } as never,
    { apiKey: o.apiKey, runId: crypto.randomUUID(), signal: o.signal },
  )) as unknown as LiveControl;
}

/** Why a call did not start, in the provider's words. For the log and the check, not for customers. */
export function startError(e: unknown) {
  const err = e as {
    name?: string;
    code?: string;
    message?: string;
    httpStatus?: number;
    remoteMessage?: string;
    ran?: "no" | "ended" | "unknown";
  };
  return {
    code: String(err.code ?? err.name ?? "unknown").slice(0, 80),
    status: err.httpStatus ?? null,
    ran:
      err.ran ??
      (err.httpStatus && err.httpStatus >= 400 && err.httpStatus < 500
        ? ("no" as const)
        : ("unknown" as const)),
    message: String(err.remoteMessage ?? err.message ?? "").slice(0, 300),
  };
}

/** The line-by-line stream a call sends its page, and the signal that the page has gone. */
export function pageStream(request: Request) {
  const encoder = new TextEncoder();
  const gone = new AbortController();
  if (request.signal?.aborted) gone.abort();
  request.signal?.addEventListener("abort", () => gone.abort(), { once: true });
  let out: ReadableStreamDefaultController<Uint8Array> | null = null;
  const stream = new ReadableStream<Uint8Array>({
    start(c) {
      out = c;
    },
    cancel() {
      gone.abort();
    },
  });
  return {
    stream,
    gone: gone.signal,
    emit(event: LivePageEvent): boolean {
      try {
        out!.enqueue(encoder.encode(`${JSON.stringify(event)}\n`));
        return true;
      } catch {
        return false;
      }
    },
    close() {
      try {
        out?.close();
      } catch {
        /* the page has gone */
      }
    },
  };
}

export async function sha256(text: string): Promise<string> {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
