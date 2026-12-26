// Companion voice: provider failure -> secondary provider -> on-device speech, with honest
// per-cause states. Run with `bun test tests/voice-fallback.test.ts` (npm run test:voice).
// No network, no keys: fetch, the router, auth, Supabase, <audio>, AudioContext and
// speechSynthesis are all faked. Regression for the owner-reported "Voice unavailable"
// (TestFlight 1.0.0): /api/tts answered provider failures with HTTP 200 + JSON, which the
// player cached and tried to decode as audio.
import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";

// ---- shared mocks -------------------------------------------------------------------------------
const real = await import("@tanstack/react-router");
mock.module("@tanstack/react-router", () => ({
  ...real,
  createFileRoute: () => (opts: unknown) => ({ options: opts }),
}));
mock.module("../src/lib/api/auth.server.ts", () => ({
  requireUser: async (req: Request) =>
    req.headers.get("authorization")?.startsWith("Bearer ")
      ? { userId: "user-1" }
      : { response: Response.json({ error: "Unauthorized" }, { status: 401 }) },
}));
const alerts: Array<{ message: string }> = [];
mock.module("../src/lib/ops/alert.server.ts", () => ({
  notifyOwnerAsync: (p: { message: string }) => void alerts.push(p),
}));
mock.module("../src/integrations/supabase/client.ts", () => ({
  supabase: {
    auth: { getSession: async () => ({ data: { session: { access_token: "tok" } } }) },
  },
}));

// RestPilot's route gates (AI consent, per-minute limit, daily allowance, usage debit) are
// faked here; their own behaviour is covered by ai-consent / ai-limit-truth tests.
type TestHold = { units: number; release?: () => Promise<void> };
const gate = {
  consentRefused: false,
  refused: false,
  holds: [] as TestHold[],
  released: 0,
  settled: [] as TestHold[],
  usage: [] as Array<{ intent: string }>,
};
mock.module("../src/lib/ai/consent.server.ts", () => ({
  requireAIConsent: async () =>
    gate.consentRefused
      ? new Response(JSON.stringify({ code: "ai_consent_required" }), {
          status: 403,
          headers: { "content-type": "application/json", "x-restpilot-ai-consent": "required" },
        })
      : null,
}));
mock.module("../src/lib/api/ratelimit.server.ts", () => ({
  enforceRateLimit: async () => null,
  RATE_LIMITS: { tts: {}, stt: {} },
}));
mock.module("../src/lib/ai/log.server.ts", () => ({
  requireAIBudget: async (_u: string, _admin: unknown, hold: TestHold) => {
    gate.holds.push(hold);
    if (gate.refused) return json(429, { code: "daily_limit" });
    hold.release = async () => {
      gate.released++;
    };
    return null;
  },
  recordAIUsage: async (_u: string, e: { intent: string }, _admin: unknown, hold: TestHold) => {
    gate.usage.push(e);
    gate.settled.push(hold);
    delete hold.release;
  },
  estimateTtsTokens: (chars: number) => chars,
  estimateElevenLabsTokens: (chars: number) => 2 * chars,
  estimateSttTokens: (bytes: number) => bytes,
}));
// The client's consent-gated fetch: passes straight through to the faked fetch unless the
// user has not allowed AI data sharing, in which case NOTHING is sent (as in production).
const clientGate = { consent: true, sent: 0 };
mock.module("../src/lib/ai/consent-client.ts", () => ({
  aiFetchBackground: async (input: RequestInfo | URL, init?: RequestInit) => {
    if (!clientGate.consent) {
      return new Response(JSON.stringify({ code: "ai_consent_required" }), {
        status: 403,
        headers: { "content-type": "application/json", "x-restpilot-ai-consent": "required" },
      });
    }
    clientGate.sent += 1;
    return globalThis.fetch(input, init);
  },
}));

const realFetch = globalThis.fetch;
const realLog = { error: console.error, log: console.log, warn: console.warn };
type Seen = { url: string; init?: RequestInit };
let seen: Seen[] = [];
function stubFetch(fn: (url: string, init?: RequestInit) => Response | Promise<Response>) {
  seen = [];
  globalThis.fetch = (async (u: unknown, init?: RequestInit) => {
    const url = String(u instanceof Request ? u.url : u);
    seen.push({ url, init });
    return fn(url, init);
  }) as typeof fetch;
}
const MP3 = () =>
  new Response(new Uint8Array(2048).fill(7), {
    status: 200,
    headers: { "content-type": "audio/mpeg" },
  });
const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

const { resetSpeechModels } = await import("../src/lib/ai/speech-models.server");
beforeEach(() => {
  resetSpeechModels(); // a refusal is remembered by the server, not by the next test
  alerts.length = 0;
  gate.consentRefused = false;
  gate.usage.length = 0;
  gate.holds.length = gate.settled.length = gate.released = 0;
  gate.refused = false;
  clientGate.consent = true;
  clientGate.sent = 0;
  console.error = () => undefined;
  console.warn = () => undefined;
  console.log = () => undefined;
});
afterEach(() => {
  globalThis.fetch = realFetch;
  Object.assign(console, realLog);
});

describe("voice budget reservations", () => {
  const keys = ["LOVABLE_API_KEY", "ELEVENLABS_API_KEY"];
  const original = keys.map((k) => process.env[k]);
  beforeEach(() => {
    for (const key of keys) process.env[key] = "mock";
  });
  afterEach(() => {
    keys.forEach((key, i) => {
      if (original[i] === undefined) delete process.env[key];
      else process.env[key] = original[i];
    });
  });
  type VoiceRoute = "tts" | "tts-elevenlabs" | "stt";
  async function call(name: VoiceRoute, text = "hello") {
    const mod =
      name === "tts"
        ? await import("../src/routes/api/tts.ts")
        : name === "tts-elevenlabs"
          ? await import("../src/routes/api/tts-elevenlabs.ts")
          : await import("../src/routes/api/stt.ts");
    type Handler = (a: { request: Request }) => Promise<Response>;
    const handler = (
      mod.Route as unknown as { options: { server: { handlers: { POST: Handler } } } }
    ).options.server.handlers.POST;
    const form = new FormData();
    form.append("file", new Blob([new Uint8Array(257)]), "speech.wav");
    return handler({
      request: new Request("https://app.test/api/" + name, {
        method: "POST",
        headers: { authorization: "Bearer tok" },
        body: name === "stt" ? form : JSON.stringify({ text, mode: "sleep" }),
      }),
    });
  }

  for (const name of ["tts", "tts-elevenlabs", "stt"] as const) {
    test(name + " refuses an oversized hold before contacting the provider", async () => {
      gate.refused = true;
      stubFetch(MP3);
      expect((await call(name, "x".repeat(5000))).status).toBe(429);
      expect(gate.holds[0].units).toBe(name === "stt" ? 257 : name === "tts" ? 4000 : 8000);
      expect(seen.length).toBe(0);
      expect(gate.usage).toEqual([]);
    });
  }

  for (const name of ["tts", "tts-elevenlabs"] as const) {
    test(name + " settles once after first bytes and streams a delayed tail", async () => {
      let tail!: ReadableStreamDefaultController<Uint8Array>;
      let heldAtFetch = 0;
      stubFetch(() => {
        heldAtFetch = gate.holds[0].units;
        return new Response(
          new ReadableStream({
            start(c) {
              tail = c;
              c.enqueue(new Uint8Array(0));
              c.enqueue(new Uint8Array([1, 2]));
            },
          }),
          { headers: { "content-type": "audio/mpeg" } },
        );
      });
      const res = await call(name);
      expect(heldAtFetch).toBe(name === "tts" ? 5 : "[slowly] hello".length * 2);
      expect(gate.settled.length).toBe(1);
      expect(gate.settled[0]).toBe(gate.holds[0]);
      expect(gate.released).toBe(0);
      tail.enqueue(new Uint8Array([3]));
      tail.close();
      expect(Array.from(new Uint8Array(await res.arrayBuffer()))).toEqual([1, 2, 3]);
    });
    for (const kind of ["empty", "broken", "json"]) {
      test(name + " releases without charging on " + kind + " before audio", async () => {
        stubFetch(() =>
          kind === "json"
            ? json(200, { error: "no audio" })
            : new Response(
                new ReadableStream({
                  start(c) {
                    if (kind === "broken") c.error(new Error("lost connection"));
                    else c.close();
                  },
                }),
                { headers: { "content-type": "audio/mpeg" } },
              ),
        );
        expect((await call(name)).status).toBe(502);
        expect(gate.released).toBe(1);
        expect(gate.usage).toEqual([]);
      });
    }
  }

  test("STT settles the file-size estimate once on a usable transcript", async () => {
    stubFetch(() => json(200, { text: " ok " }));
    expect(await (await call("stt")).json()).toEqual({ text: "ok" });
    expect(gate.usage).toMatchObject([{ promptTokens: 257 }]);
    expect(gate.settled[0]).toBe(gate.holds[0]);
    expect(gate.released).toBe(0);
  });
  for (const kind of ["blank", "malformed", "failed"]) {
    test("STT releases without a debit on " + kind + " transcription", async () => {
      stubFetch(() =>
        kind === "malformed"
          ? new Response("bad")
          : json(kind === "blank" ? 200 : 503, { text: "   " }),
      );
      await call("stt");
      expect(gate.usage).toEqual([]);
      expect(gate.released).toBe(1);
    });
  }
});

// ---- /api/tts route ------------------------------------------------------------------------------
describe("/api/tts route: honest status codes", () => {
  const route = async () => {
    const mod = await import("../src/routes/api/tts.ts");
    return (mod.Route as unknown as { options: { server: { handlers: { POST: Handler } } } })
      .options.server.handlers.POST;
  };
  type Handler = (a: { request: Request }) => Promise<Response>;
  const post = (body: unknown, authed = true) =>
    new Request("https://app.test/api/tts", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(authed ? { authorization: "Bearer tok" } : {}),
      },
      body: JSON.stringify(body),
    });
  const KEY = "lovable_SECRET_KEY_VALUE";
  beforeEach(() => {
    process.env.LOVABLE_API_KEY = KEY;
  });
  afterEach(() => {
    delete process.env.LOVABLE_API_KEY;
  });

  test("200 audio from the provider streams through as audio/mpeg", async () => {
    stubFetch(() => MP3());
    const r = await (await route())({ request: post({ text: "hello there" }) });
    expect(r.status).toBe(200);
    expect(r.headers.get("content-type")).toBe("audio/mpeg");
    expect((await r.arrayBuffer()).byteLength).toBe(2048);
  });

  test("no auth -> 401 and no provider call", async () => {
    stubFetch(() => MP3());
    const r = await (await route())({ request: post({ text: "hi" }, false) });
    expect(r.status).toBe(401);
    expect(seen.length).toBe(0);
  });

  // RestPilot contract (src/lib/ai/refusal.ts): a PROVIDER problem is never a 402/429 (those are
  // the user's own allowance / per-minute limit); it is a 503 (credits, busy) or 502, with a `code`.
  test.each([
    [402, 503, "credits", "ai_provider_unavailable"],
    [429, 503, "rate_limit", "ai_provider_busy"],
    [500, 502, "unavailable", "ai_provider_unavailable"],
    [503, 502, "unavailable", "ai_provider_unavailable"],
    [401, 502, "config", "ai_provider_unavailable"], // gateway rejected our key
    [403, 502, "config", "ai_provider_unavailable"],
    [404, 502, "config", "ai_provider_unavailable"], // gateway has no audio/speech endpoint or model
  ])("provider %i -> HTTP %i reason '%s' (never a 200)", async (up, status, reason, code) => {
    stubFetch(() => new Response("provider says no", { status: up }));
    const r = await (await route())({ request: post({ text: "hi" }) });
    const txt = await r.text();
    expect(r.status).toBe(status); // old code returned 200 for every one of these
    expect(r.status).not.toBe(402);
    expect(r.status).not.toBe(429);
    expect(JSON.parse(txt)).toMatchObject({ fallback: true, reason, code });
    expect(r.headers.get("x-tts-reason")).toBe(reason);
    expect(txt).not.toContain(KEY);
    expect(gate.usage).toEqual([]); // a failed provider call debits nothing
  });

  test("a served request is debited once; the consent gate refuses before any provider call", async () => {
    stubFetch(() => MP3());
    await (await (await route())({ request: post({ text: "hello there" }) })).arrayBuffer();
    expect(gate.usage).toEqual([
      {
        intent: "tts",
        model: "openai/gpt-4o-mini-tts",
        promptTokens: "hello there".length,
        startedAt: expect.any(Number),
      },
    ]);
    gate.consentRefused = true;
    stubFetch(() => MP3());
    const r = await (await route())({ request: post({ text: "hello there" }) });
    expect(r.status).toBe(403);
    expect(seen.length).toBe(0);
  });

  test("missing LOVABLE_API_KEY -> 502 config, no upstream call", async () => {
    delete process.env.LOVABLE_API_KEY;
    stubFetch(() => MP3());
    const r = await (await route())({ request: post({ text: "hi" }) });
    expect(r.status).toBe(502);
    expect(await r.json()).toMatchObject({ reason: "config" });
    expect(seen.length).toBe(0);
  });

  test("provider 200 with a JSON body is NOT relayed as audio/mpeg", async () => {
    stubFetch(() => json(200, { error: "model not found" }));
    const r = await (await route())({ request: post({ text: "hi" }) });
    expect(r.status).toBe(502);
    expect(r.headers.get("content-type")).toContain("application/json");
    expect(await r.json()).toMatchObject({ reason: "unavailable" });
    expect(gate.usage).toEqual([]); // not audio -> not debited
  });

  test("provider 200 with an empty body -> 502, not silent 'audio'", async () => {
    stubFetch(() => new Response(null, { status: 200, headers: { "content-type": "audio/mpeg" } }));
    const r = await (await route())({ request: post({ text: "hi" }) });
    expect(r.status).toBe(502);
  });

  test("network error / timeout -> 502 unavailable, not a thrown error", async () => {
    stubFetch(() => {
      throw new DOMException("aborted", "AbortError");
    });
    const r = await (await route())({ request: post({ text: "hi" }) });
    expect(r.status).toBe(502);
    expect(await r.json()).toMatchObject({ reason: "unavailable" });
  });
});

// ---- tts-fetch provider chain --------------------------------------------------------------------
describe("fetchSpeechAudio: provider chain", () => {
  let tf: typeof import("../src/lib/companion/tts-fetch.ts");
  beforeEach(async () => {
    tf = await import("../src/lib/companion/tts-fetch.ts");
    tf.resetTtsProviderHealth();
  });
  const base = {
    text: "hello",
    mode: "normal",
    token: "tok",
    voices: { openai: "sage", elevenlabs: "EXAVITQu4vr4xnSDxMaL" },
    isOnline: () => true,
  };
  const run = (preferred: "openai" | "elevenlabs", extra = {}) =>
    tf.fetchSpeechAudio({ ...base, preferred, ...extra });

  test("200 audio from the preferred provider", async () => {
    stubFetch(() => MP3());
    const r = await run("openai");
    expect(r.ok && r.provider).toBe("openai");
    expect(seen.map((s) => s.url)).toEqual(["/api/tts"]);
    expect(new Headers(seen[0].init?.headers).get("authorization")).toBe("Bearer tok");
  });

  test("the user's own allowance (429 code daily_limit) is 'allowance', not provider credits; the other provider is not tried", async () => {
    stubFetch(() => json(429, { code: "daily_limit", error: "used up" }));
    const r = await run("elevenlabs");
    expect(r).toMatchObject({ ok: false, reason: "allowance" });
    expect(seen.map((s) => s.url)).toEqual(["/api/tts-elevenlabs"]);
    expect(tf.ttsReasonMessage("allowance")).toMatch(/allowance/);
    expect(tf.ttsReasonMessage("allowance")).not.toMatch(/credits/);
  });

  test("a per-minute pause (code rate_limited) and a busy provider (503 ai_provider_busy) both read as 'rate_limit'", async () => {
    expect(tf.classifyTtsFailure(429, null, "rate_limited")).toBe("rate_limit");
    expect(tf.classifyTtsFailure(503, "rate_limit", "ai_provider_busy")).toBe("rate_limit");
    expect(tf.classifyTtsFailure(503, "credits", "ai_provider_unavailable")).toBe("credits");
    expect(tf.classifyTtsFailure(503, null, "ai_budget_unavailable")).toBe("unavailable");
    // Older server during a rollout: bare statuses keep their meaning (a bare 429 is NOT the allowance).
    expect(tf.classifyTtsFailure(429)).toBe("rate_limit");
    expect(tf.classifyTtsFailure(402)).toBe("credits");
  });

  test("AI data sharing not allowed (403 + consent header) -> 'consent': no cool-down, other provider not tried", async () => {
    stubFetch(
      () =>
        new Response(JSON.stringify({ code: "ai_consent_required" }), {
          status: 403,
          headers: { "content-type": "application/json", "x-restpilot-ai-consent": "required" },
        }),
    );
    const r = await run("elevenlabs");
    expect(r).toMatchObject({ ok: false, reason: "consent" });
    expect(seen.length).toBe(1);
    expect(tf.isTtsProviderCoolingDown("elevenlabs")).toBe(false); // permission can be granted any moment
    expect(tf.ttsBadgeLabel("tts_consent")).toMatch(/AI voice is off/);
  });

  test("tts-fetch's mirrored constants match their sources (it stays import-free on purpose)", async () => {
    const consent = await import("../src/lib/ai/consent.ts");
    const refusal = await import("../src/lib/ai/refusal.ts");
    expect(tf.TTS_CONSENT_HEADER).toBe(consent.AI_CONSENT_HEADER);
    expect(refusal.AI_REFUSAL.DAILY_LIMIT).toBe("daily_limit");
    expect(refusal.AI_REFUSAL.RATE_LIMITED).toBe("rate_limited");
    expect(refusal.AI_REFUSAL.PROVIDER_BUSY).toBe("ai_provider_busy");
  });

  test("default chain is OpenAI only: ElevenLabs (paid, opt-in) is never called for a default user", async () => {
    stubFetch((url) => (url === "/api/tts" ? json(429, { reason: "rate_limit" }) : MP3()));
    const r = await run("openai");
    expect(r).toMatchObject({ ok: false, reason: "rate_limit" });
    expect(seen.map((s) => s.url)).toEqual(["/api/tts"]);
    expect(r.attempts).toEqual([{ provider: "openai", reason: "rate_limit", status: 429 }]);
  });

  test("a user who chose ElevenLabs: it is primary, OpenAI is its fallback (with OpenAI's voice id)", async () => {
    stubFetch((url) => (url === "/api/tts-elevenlabs" ? json(502, { reason: "config" }) : MP3()));
    const r = await run("elevenlabs");
    expect(r.ok && r.provider).toBe("openai");
    expect(seen.map((s) => s.url)).toEqual(["/api/tts-elevenlabs", "/api/tts"]);
    expect(JSON.parse(String(seen[1].init?.body)).voice).toBe("sage");
  });

  test("opted-in user, both providers down -> most actionable reason (credits beats unavailable)", async () => {
    stubFetch((url) =>
      url === "/api/tts" ? json(402, { reason: "credits" }) : json(502, { reason: "unavailable" }),
    );
    const r = await run("elevenlabs");
    expect(r).toMatchObject({ ok: false, reason: "credits" });
    expect(r.attempts.length).toBe(2);
  });

  test("401 (our session) stops the chain: second provider would fail identically", async () => {
    stubFetch(() => json(401, { error: "Invalid session" }));
    const r = await run("openai");
    expect(r).toMatchObject({ ok: false, reason: "auth" });
    expect(seen.length).toBe(1);
    expect(tf.isTtsProviderCoolingDown("openai")).toBe(false); // not the provider's fault
  });

  test("timeout -> next provider (opted-in user); reason 'timeout' when both stall", async () => {
    const stall = (_u: string, init?: RequestInit) =>
      new Promise<Response>((_res, rej) =>
        init?.signal?.addEventListener("abort", () => rej(new DOMException("x", "AbortError"))),
      );
    stubFetch(stall);
    const r = await run("elevenlabs", { timeoutMs: { openai: 20, elevenlabs: 20 } });
    expect(r).toMatchObject({ ok: false, reason: "timeout" });
    stubFetch((url, init) => (url === "/api/tts-elevenlabs" ? stall(url, init) : MP3()));
    tf.resetTtsProviderHealth();
    const r2 = await run("elevenlabs", { timeoutMs: { elevenlabs: 20 } });
    expect(r2.ok && r2.provider).toBe("openai");
  });

  test("legacy 200 + JSON body is 'empty', never returned as audio", async () => {
    stubFetch(() => json(200, { fallback: true, reason: "unavailable" }));
    const r = await run("openai");
    expect(r).toMatchObject({ ok: false, reason: "empty" });
  });

  test("200 audio/mpeg with a tiny/empty body is 'empty'", async () => {
    stubFetch(
      () =>
        new Response(new Uint8Array(10), {
          status: 200,
          headers: { "content-type": "audio/mpeg" },
        }),
    );
    expect(await run("openai")).toMatchObject({ ok: false, reason: "empty" });
  });

  test("network failure while offline -> 'offline' (no second attempt)", async () => {
    stubFetch(() => {
      throw new TypeError("Failed to fetch");
    });
    const r = await run("openai", { isOnline: () => false });
    expect(r).toMatchObject({ ok: false, reason: "offline" });
    expect(seen.length).toBe(1);
  });

  test("a failed provider cools down (skipped) and recovers after the window — no permanent latch", async () => {
    let t = 1_000;
    const now = () => t;
    stubFetch((url) => (url === "/api/tts-elevenlabs" ? json(402, { reason: "credits" }) : MP3()));
    await run("elevenlabs", { now });
    expect(tf.isTtsProviderCoolingDown("elevenlabs", t)).toBe(true);
    seen = [];
    await run("elevenlabs", { now });
    expect(seen.map((s) => s.url)).toEqual(["/api/tts"]); // ElevenLabs skipped
    t += tf.COOLDOWN_MS.credits + 1;
    expect(tf.isTtsProviderCoolingDown("elevenlabs", t)).toBe(false);
    stubFetch(() => MP3());
    const r = await run("elevenlabs", { now });
    expect(r.ok && r.provider).toBe("elevenlabs");
  });

  test("a provider in cool-down is NEVER called, even when it is the only one left", async () => {
    let t = 1_000;
    const now = () => t;
    stubFetch(() => json(402, { reason: "credits" }));
    await run("openai", { now }); // OpenAI cools down
    seen = [];
    const r = await run("openai", { now });
    expect(seen).toEqual([]); // no request at all: straight to the caller's device-voice fallback
    expect(r).toMatchObject({ ok: false, reason: "credits" }); // still reports the real cause
    t += tf.COOLDOWN_MS.credits + 1;
    stubFetch(() => MP3());
    expect((await run("openai", { now })).ok).toBe(true); // retried once the window ends
  });

  test("resetTtsProviderHealth() (the 'tap to hear' banner) lets a cooled-down provider be tried again", async () => {
    stubFetch(() => json(402, { reason: "credits" }));
    await run("openai");
    seen = [];
    await run("openai");
    expect(seen.length).toBe(0);
    tf.resetTtsProviderHealth();
    stubFetch(() => MP3());
    expect((await run("openai")).ok).toBe(true);
  });

  test("200 + JSON body LARGER than MIN_AUDIO_BYTES is rejected by the content-type check alone", async () => {
    const big = { fallback: true, reason: "unavailable", pad: "x".repeat(tf.MIN_AUDIO_BYTES * 4) };
    stubFetch(() => json(200, big));
    expect(JSON.stringify(big).length).toBeGreaterThan(tf.MIN_AUDIO_BYTES);
    expect(await run("openai")).toMatchObject({ ok: false, reason: "empty" });
    // and a large text/html error page behind a 200
    stubFetch(
      () =>
        new Response("<html>" + "x".repeat(2048) + "</html>", {
          status: 200,
          headers: { "content-type": "text/html" },
        }),
    );
    tf.resetTtsProviderHealth();
    expect(await run("openai")).toMatchObject({ ok: false, reason: "empty" });
  });

  test("barge-in: the signal aborts every in-flight request and is NOT a provider failure (no cool-down)", async () => {
    const ctrl = new AbortController();
    const aborted: string[] = [];
    stubFetch(
      (url, init) =>
        new Promise<Response>((_res, rej) =>
          init?.signal?.addEventListener("abort", () => {
            aborted.push(url);
            rej(new DOMException("x", "AbortError"));
          }),
        ),
    );
    const p1 = run("elevenlabs", { signal: ctrl.signal });
    const p2 = run("openai", { signal: ctrl.signal, text: "another" });
    await new Promise((r) => setTimeout(r, 10));
    ctrl.abort();
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1.ok).toBe(false);
    expect(r2.ok).toBe(false);
    expect(aborted.length).toBe(2); // both in-flight requests were aborted
    expect(tf.isTtsProviderCoolingDown("elevenlabs")).toBe(false);
    expect(tf.isTtsProviderCoolingDown("openai")).toBe(false);
    expect(r1.attempts).toEqual([]); // nothing recorded as a failure
    // an already-aborted signal does not even start a request
    seen = [];
    await run("openai", { signal: ctrl.signal });
    expect(seen).toEqual([]);
  });

  test("first transient failure cools a provider down only briefly; the long window comes after two in a row", async () => {
    let t = 1_000;
    const now = () => t;
    stubFetch(() => json(502, { reason: "unavailable" }));
    await run("openai", { now });
    expect(tf.isTtsProviderCoolingDown("openai", t + tf.FIRST_FAILURE_COOLDOWN_MS - 1)).toBe(true);
    expect(tf.isTtsProviderCoolingDown("openai", t + tf.FIRST_FAILURE_COOLDOWN_MS + 1)).toBe(false);
    t += tf.FIRST_FAILURE_COOLDOWN_MS + 10;
    await run("openai", { now }); // second consecutive failure
    expect(tf.isTtsProviderCoolingDown("openai", t + tf.COOLDOWN_MS.unavailable - 1)).toBe(true);
    // success resets the streak
    t += tf.COOLDOWN_MS.unavailable + 10;
    stubFetch(() => MP3());
    expect((await run("openai", { now })).ok).toBe(true);
    stubFetch(() => json(502, { reason: "unavailable" }));
    await run("openai", { now });
    expect(tf.isTtsProviderCoolingDown("openai", t + tf.FIRST_FAILURE_COOLDOWN_MS + 1)).toBe(false);
  });

  test("two requests already in flight when a provider fails do not escalate it to the long cool-down", async () => {
    let t = 1_000;
    const now = () => t;
    const gates: Array<() => void> = [];
    stubFetch(
      () =>
        new Promise<Response>((res) => {
          gates.push(() => res(json(502, { reason: "unavailable" })));
        }),
    );
    const a = run("openai", { now, text: "one" });
    const b = run("openai", { now, text: "two" }); // started at the same time
    await new Promise((r) => setTimeout(r, 5));
    t += 50;
    gates[0]();
    await a;
    t += 5;
    gates[1]();
    await b;
    expect(tf.isTtsProviderCoolingDown("openai", t + tf.FIRST_FAILURE_COOLDOWN_MS + 1)).toBe(false);
  });

  test("kill switch: a disabled provider is never called", async () => {
    stubFetch(() => json(502, { reason: "unavailable" }));
    await run("openai", { enabled: (p: string) => p !== "elevenlabs" });
    expect(seen.map((s) => s.url)).toEqual(["/api/tts"]);
  });
});

// ---- device speech --------------------------------------------------------------------------------
describe("speakOnDevice", () => {
  class FakeUtterance {
    text: string;
    lang = "";
    rate = 1;
    volume = 1;
    voice: unknown = null;
    onstart: (() => void) | null = null;
    onend: (() => void) | null = null;
    onerror: ((e: { error: string }) => void) | null = null;
    constructor(text: string) {
      this.text = text;
    }
  }
  const mk = (script: (u: FakeUtterance) => void) => {
    const spoken: FakeUtterance[] = [];
    return {
      spoken,
      synth: {
        speak: (u: FakeUtterance) => {
          spoken.push(u);
          setTimeout(() => script(u), 0);
        },
        cancel: () => undefined,
        getVoices: () => [
          { name: "Samantha", voiceURI: "a", lang: "en-US" },
          { name: "Ava (Enhanced)", voiceURI: "b", lang: "en-US" },
        ],
      } as unknown as SpeechSynthesis,
      makeUtterance: (t: string) => new FakeUtterance(t) as unknown as SpeechSynthesisUtterance,
    };
  };
  let ds: typeof import("../src/lib/companion/device-speech.ts");
  beforeEach(async () => {
    ds = await import("../src/lib/companion/device-speech.ts");
  });

  test("speaks with the enhanced voice and resolves 'spoken' on end", async () => {
    const f = mk((u) => {
      u.onstart?.();
      u.onend?.();
    });
    let started = false;
    const r = await ds.speakOnDevice("hello", {
      ...f,
      lang: "en-US",
      onStart: () => (started = true),
    });
    expect(r).toBe("spoken");
    expect(started).toBe(true);
    expect((f.spoken[0].voice as { name: string }).name).toBe("Ava (Enhanced)");
  });
  test("not-allowed -> 'blocked' (needs a tap)", async () => {
    const f = mk((u) => u.onerror?.({ error: "not-allowed" }));
    expect(await ds.speakOnDevice("hello", f)).toBe("blocked");
  });
  test("never starts -> 'blocked' after the start timeout (iOS silently drops it)", async () => {
    const f = mk(() => undefined);
    expect(await ds.speakOnDevice("hello", { ...f, startTimeoutMs: 20 })).toBe("blocked");
  });
  for (const error of ["canceled", "interrupted"]) {
    test(`OS ${error} does not count as completed speech`, async () => {
      const f = mk((u) => u.onerror?.({ error }));
      expect(await ds.speakOnDevice("hello", f)).toBe("interrupted");
    });
  }
  test("no speechSynthesis -> 'unsupported'", async () => {
    expect(await ds.speakOnDevice("hello", { synth: null })).toBe("unsupported");
  });

  /** Records the delays of the timers speakOnDevice arms, and lets a test fire them by hand. */
  function spyTimers() {
    const real = globalThis.setTimeout;
    const armed: Array<{ ms: number; fn: () => void }> = [];
    globalThis.setTimeout = ((fn: () => void, ms?: number) => {
      // Long timers (the watchdogs) are recorded and not armed; short ones run for real.
      if ((ms ?? 0) >= 1000) {
        armed.push({ ms: ms ?? 0, fn });
        return real(() => undefined, 0);
      }
      return real(fn, ms);
    }) as unknown as typeof setTimeout;
    return { armed, restore: () => (globalThis.setTimeout = real) };
  }

  test("the iOS 'start' watchdog is 8 s on first use (voices load slowly) and 4 s afterwards", async () => {
    const fresh = (await import("../src/lib/companion/device-speech.ts?watchdog")) as typeof ds;
    const f = mk((u) => {
      u.onstart?.();
      u.onend?.();
    });
    const t = spyTimers();
    try {
      await fresh.speakOnDevice("hello", f);
      await fresh.speakOnDevice("hello again", f);
    } finally {
      t.restore();
    }
    const startWatchdogs = t.armed.map((a) => a.ms).filter((ms) => ms === 8000 || ms === 4000);
    expect(startWatchdogs).toEqual([8000, 4000]);
  });

  test("old timers and delayed startup cannot cancel or announce a newer reply", async () => {
    let cancelled = 0;
    let starts = 0;
    const f = mk(() => undefined);
    f.synth.cancel = () => void (cancelled += 1); // WebKit sends no callback.
    const t = spyTimers();
    try {
      const old = ds.speakOnDevice("old", { ...f, onStart: () => starts++ });
      ds.cancelDeviceSpeech(f.synth);
      const current = ds.speakOnDevice("new", f);
      f.spoken[0].onstart?.();
      t.armed[0].fn();
      t.armed[1].fn();
      expect(starts).toBe(0);
      expect(cancelled).toBe(1);
      f.spoken[1].onstart?.();
      f.spoken[1].onend?.();
      expect(await old).toBe("interrupted");
      expect(await current).toBe("spoken");
    } finally {
      t.restore();
    }
  });

  test("when the OS never reports the end, the end timer cancels the utterance", async () => {
    let cancelled = 0;
    const f = mk((u) => u.onstart?.()); // starts, never ends
    f.synth.cancel = () => void (cancelled += 1);
    const t = spyTimers();
    let result: Promise<string>;
    try {
      result = ds.speakOnDevice("hello", f);
      await new Promise((r) => setImmediate(r));
      const end = t.armed.find((a) => a.ms === 8000 + "hello".length * 120);
      expect(end).toBeTruthy();
      end!.fn();
    } finally {
      t.restore();
    }
    expect(await result).toBe("interrupted");
    expect(cancelled).toBe(1);
  });
});

// ---- speak(): end-to-end through the real playback pipeline ---------------------------------------
describe("speak(): provider failure -> device voice -> distinct error states", () => {
  type Status = { status: string; reason?: string };
  let events: Status[] = [];
  let degraded: unknown[] = [];
  const audioBehavior = { mode: "ok" as "ok" | "NotAllowedError" | "NotSupportedError" };
  const deviceBehavior = { mode: "ok" as "ok" | "blocked" | "missing" | "interrupted" };
  let n = 0;
  let speakMod: typeof import("../src/lib/companion/speak.ts");
  let tf: typeof import("../src/lib/companion/tts-fetch.ts");

  class FakeAudio {
    src = "";
    currentSrc = "";
    volume = 1;
    preload = "";
    crossOrigin = "";
    paused = true;
    ended = false;
    currentTime = 0;
    onended: (() => void) | null = null;
    onerror: (() => void) | null = null;
    onpause: (() => void) | null = null;
    setAttribute() {}
    pause() {
      this.paused = true;
    }
    play() {
      if (audioBehavior.mode !== "ok") {
        return Promise.reject(new DOMException("x", audioBehavior.mode));
      }
      this.paused = false;
      setTimeout(() => this.onended?.(), 5);
      return Promise.resolve();
    }
  }
  class FakeAudioContext {
    state = "running";
    sampleRate = 44100;
    destination = {};
    resume = async () => undefined;
    createGain = () => ({ gain: { value: 1 }, connect() {} });
    createWaveShaper = () => ({ curve: null, oversample: "", connect() {} });
    createAnalyser = () => ({
      fftSize: 0,
      smoothingTimeConstant: 0,
      getByteTimeDomainData: (b: Uint8Array) => b.fill(128),
      connect() {},
    });
    createMediaElementSource = () => ({ connect() {} });
    createBuffer = () => ({ getChannelData: () => new Float32Array(4) });
    createBufferSource = () => ({ connect() {}, start() {}, buffer: null });
  }

  beforeEach(async () => {
    events = [];
    degraded = [];
    audioBehavior.mode = "ok";
    deviceBehavior.mode = "ok";
    const win = new EventTarget() as EventTarget & Record<string, unknown>;
    const store: Record<string, string> = {};
    win.localStorage = {
      getItem: (k: string) => store[k] ?? null,
      setItem: (k: string, v: string) => void (store[k] = v),
    };
    win.AudioContext = FakeAudioContext;
    if (deviceBehavior.mode !== "missing") {
      win.speechSynthesis = {
        speak: (u: {
          onstart?: () => void;
          onend?: () => void;
          onerror?: (e: { error: string }) => void;
        }) =>
          setTimeout(() => {
            if (deviceBehavior.mode === "blocked") u.onerror?.({ error: "not-allowed" });
            else {
              u.onstart?.();
              if (deviceBehavior.mode === "interrupted") u.onerror?.({ error: "interrupted" });
              else u.onend?.();
            }
          }, 0),
        cancel() {},
        getVoices: () => [],
      };
    }
    Object.assign(globalThis, {
      window: win,
      Audio: FakeAudio,
      SpeechSynthesisUtterance: class {
        constructor(public text: string) {}
      },
      requestAnimationFrame: () => 0,
      cancelAnimationFrame: () => undefined,
    });
    Object.defineProperty(globalThis, "navigator", {
      value: { onLine: true, language: "en-US" },
      configurable: true,
    });
    URL.createObjectURL = () => "blob:fake";
    URL.revokeObjectURL = () => undefined;
    win.addEventListener("companion:voice-status", (e) =>
      events.push((e as CustomEvent<Status>).detail),
    );
    win.addEventListener("companion:voice-degraded", (e) =>
      degraded.push((e as CustomEvent).detail),
    );
    speakMod = await import("../src/lib/companion/speak.ts");
    tf = await import("../src/lib/companion/tts-fetch.ts");
    tf.resetTtsProviderHealth();
    n += 1;
  });

  const say = (label: string) => speakMod.speak(`Test sentence ${label} number ${n}.`, {});
  const last = () => events.filter((e) => e.status === "failed").at(-1);

  test("happy path: provider audio plays and ends", async () => {
    stubFetch(() => MP3());
    await say("happy");
    expect(events.map((e) => e.status)).toEqual(["started", "ended"]);
  });

  test("autoplay rejection (NotAllowedError) -> 'autoplay_blocked' (needs a tap), not a generic error", async () => {
    stubFetch(() => MP3());
    audioBehavior.mode = "NotAllowedError";
    await say("autoplay");
    expect(last()).toEqual({ status: "failed", reason: "autoplay_blocked" });
  });

  test("decode failure (NotSupportedError) -> 'playback_error', does not ask for a tap", async () => {
    stubFetch(() => MP3());
    audioBehavior.mode = "NotSupportedError";
    await say("decode");
    expect(last()).toEqual({ status: "failed", reason: "playback_error" });
  });

  test("OpenAI 402 (default chain) -> speaks with the DEVICE voice; no failure shown, ElevenLabs never called", async () => {
    stubFetch((url) =>
      url === "/api/tts" ? json(402, { reason: "credits" }) : json(502, { reason: "unavailable" }),
    );
    await say("device");
    expect(events.map((e) => e.status)).toEqual(["started", "ended"]);
    expect(degraded).toEqual([{ via: "device", cause: "credits" }]);
    expect(seen.map((x) => x.url)).toEqual(["/api/tts"]);
  });

  test("legacy 200+JSON from /api/tts is never played as audio or cached: the device voice speaks", async () => {
    stubFetch(() => json(200, { fallback: true, reason: "unavailable", pad: "x".repeat(600) }));
    await say("legacy json");
    // The player never saw the JSON; the iPhone voice took over.
    expect(events.map((e) => e.status)).toEqual(["started", "ended"]);
    expect(degraded).toEqual([{ via: "device", cause: "empty" }]);
  });

  test("AI data sharing off -> nothing is sent to a provider; the on-device voice speaks", async () => {
    clientGate.consent = false;
    stubFetch(() => MP3());
    await say("no consent");
    expect(seen.length).toBe(0);
    expect(events.map((e) => e.status)).toEqual(["started", "ended"]);
    expect(degraded).toEqual([{ via: "device", cause: "consent" }]);
  });

  test("the user's allowance used up -> device voice, and the cool-down stops further requests", async () => {
    stubFetch(() => json(429, { code: "daily_limit", error: "used up" }));
    await say("allowance one");
    await say("allowance two");
    expect(degraded.map((d) => (d as { cause: string }).cause)).toEqual(["allowance", "allowance"]);
    expect(seen.length).toBe(1); // the second sentence did not hit the route again
  });

  test("device interruption after start reports playback failure and no fallback success", async () => {
    stubFetch(() => json(502, { reason: "unavailable" }));
    deviceBehavior.mode = "interrupted";
    await say("device interrupted");
    expect(last()).toEqual({ status: "failed", reason: "playback_error" });
    expect(degraded).toEqual([]);
  });

  test("providers down AND device voice needs a tap -> 'autoplay_blocked'", async () => {
    stubFetch(() => json(502, { reason: "unavailable" }));
    deviceBehavior.mode = "blocked";
    await say("device blocked");
    expect(last()).toEqual({ status: "failed", reason: "autoplay_blocked" });
  });

  test("providers down, no device voice -> specific cause, not generic", async () => {
    stubFetch((url) =>
      url === "/api/tts"
        ? json(429, { reason: "rate_limit" })
        : json(429, { reason: "rate_limit" }),
    );
    delete (globalThis.window as unknown as Record<string, unknown>).speechSynthesis;
    await say("rate");
    expect(last()).toEqual({ status: "failed", reason: "tts_rate_limit" });
  });

  test("expired session -> 'tts_auth' (sign in again), the other provider is not tried", async () => {
    stubFetch(() => json(401, { error: "Invalid session" }));
    delete (globalThis.window as unknown as Record<string, unknown>).speechSynthesis;
    await say("auth");
    expect(last()).toEqual({ status: "failed", reason: "tts_auth" });
    expect(seen.length).toBe(1);
  });
});
