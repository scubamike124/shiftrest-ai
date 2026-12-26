// A local stand-in for both voice services, with real WebRTC media: a hidden Chromium page answers
// the call, listens for the end of speech in the audio it receives and plays a tone as the answer.
// It speaks OpenAI Realtime (POST /v1/realtime/calls and its control socket) and the Lovable AI
// Gateway's live socket (/v1/live/sessions). Nothing here talks to a real service.
import http from "node:http";
import { WebSocketServer } from "ws";

const page = () => {
  window.calls = {};
  window.answer = async (id, sdp, opts) => {
    const ctx = new AudioContext();
    const pc = new RTCPeerConnection();
    const out = ctx.createMediaStreamDestination();
    window.calls[id] = { pc, ctx };
    pc.addTrack(out.stream.getAudioTracks()[0], out.stream);
    let channel = null;
    const tell = (type) => channel?.readyState === "open" && channel.send(JSON.stringify({ type }));
    let playing = null; // the answer that is being spoken
    const finish = () => {
      if (!playing) return;
      clearTimeout(playing.end);
      playing.osc.stop();
      playing = null;
      window.event(id, "done");
    };
    const speak = (o, what) => {
      if (playing) return void setTimeout(() => speak(o, what), 50); // one answer after the other
      const osc = ctx.createOscillator(),
        g = ctx.createGain();
      osc.frequency.value = 220;
      g.gain.value = 0.2;
      osc.connect(g).connect(out);
      osc.start();
      if (o.holeMs) {
        const at = ctx.currentTime + o.answerMs / 2000;
        g.gain.setValueAtTime(0, at);
        g.gain.setValueAtTime(0.2, at + o.holeMs / 1000);
      }
      window.event(id, what);
      tell("response.done"); // made long before it has been spoken
      playing = { osc, end: setTimeout(finish, o.answerMs) };
    };
    pc.ondatachannel = (e) => {
      channel = e.channel;
      channel.onmessage = (m) => {
        const c = JSON.parse(m.data);
        const o = window.behave ?? opts;
        if (c.type === "conversation.item.create") window.event(id, "typed", c.item);
        else if (c.type === "output_audio_buffer.clear") finish();
        else if (c.type === "response.create" && !o.deaf) {
          tell("response.created");
          setTimeout(() => speak(o, "answer-typed"), o.thinkMs);
        }
      };
    };
    pc.ontrack = (e) => {
      const el = new Audio();
      el.muted = true;
      el.srcObject = new MediaStream([e.track]);
      void el.play();
      const an = ctx.createAnalyser();
      ctx.createMediaStreamSource(new MediaStream([e.track])).connect(an);
      const d = new Float32Array(an.fftSize);
      let voiced = 0,
        words = 0, // all that was said in this call, in ms
        quietAt = 0,
        busy = false;
      const t = setInterval(() => {
        if (pc.connectionState === "closed") return clearInterval(t);
        an.getFloatTimeDomainData(d);
        let s = 0;
        for (const v of d) s += v * v;
        const now = performance.now();
        if (Math.sqrt(s / d.length) > 0.01) {
          voiced += 20;
          words += 20;
          quietAt = now;
        } else if (voiced > 300 && !busy && !playing && now - quietAt > 500) {
          voiced = 0;
          busy = true;
          setTimeout(
            async () => {
              const o = window.behave ?? opts;
              window.event(id, "heard", { words });
              if (o.mute) return void (busy = false);
              tell("response.created");
              speak(o, "answer");
              busy = false;
            },
            (window.behave ?? opts).thinkMs,
          );
        }
      }, 20);
    };
    await pc.setRemoteDescription({ type: "offer", sdp });
    await pc.setLocalDescription(await pc.createAnswer());
    // Its own addresses are there at once; "complete" can take seconds when nobody connects any more.
    await new Promise((r) => setTimeout(r, 50));
    return pc.localDescription.sdp;
  };
  window.hang = (id) => {
    window.calls[id]?.pc.close();
    void window.calls[id]?.ctx.close();
    delete window.calls[id];
  };
};

export async function startProvider(browser, { port, thinkMs = 700, answerMs = 2500 } = {}) {
  const ctx = await browser.newContext();
  const p = await ctx.newPage();
  const socks = new Map();
  const log = [];
  const state = {
    refuse: {},
    /** The text of an answer arrives this long after its sound. */
    textLateMs: 0,
    heard: "When should I nap?",
    reply: "Try a short nap now, then dim the lights.",
    typedReply: "Two hours before bed is early enough for it.",
    opts: { thinkMs, answerMs },
    /** How long the service takes to accept a call, and to open its control connection. */
    callMs: 0,
    socketMs: 0,
    /** The next calls are accepted, and their sound is never connected. */
    dead: 0,
  };
  const send = (id, e) =>
    socks.get(id)?.ws.send(JSON.stringify({ event_id: `e${log.length}${Math.random()}`, ...e }));
  await p.exposeFunction("event", async (id, what, item) => {
    log.push({ id, what, at: Date.now(), ...(what === "heard" && item) });
    if (what === "typed") {
      log.push({ what: "text", text: item.content[0].text });
      send(id, { type: "conversation.item.added", item });
      send(id, { type: "conversation.item.done", item });
    }
    const live = socks.get(id)?.kind === "live";
    if (what === "heard")
      send(
        id,
        live
          ? { type: "session.input_transcript.delta", delta: state.heard, start_ms: 0, end_ms: 1 }
          : {
              type: "conversation.item.input_audio_transcription.completed",
              item_id: "i",
              transcript: state.heard,
            },
      );
    const typed = what === "answer-typed";
    if (typed) what = "answer";
    if (what === "answer") await new Promise((r) => setTimeout(r, state.textLateMs));
    if (what === "answer")
      for (const w of (typed ? state.typedReply : state.reply).split(/(?<= )/))
        send(id, {
          type: live ? "session.output_transcript.delta" : "response.output_audio_transcript.delta",
          delta: w,
          start_ms: 0,
          end_ms: 1,
        });
    if (what === "done" && !live)
      send(id, {
        type: "response.done",
        response: {
          status: "completed",
          usage: {
            input_token_details: {
              audio_tokens: 200,
              text_tokens: 1800,
              cached_tokens_details: { audio_tokens: 0, text_tokens: 1700 },
            },
            output_token_details: { audio_tokens: 60, text_tokens: 20 },
          },
        },
      });
  });
  await p.goto("about:blank");
  await p.evaluate(page);
  let n = 0;
  const server = http.createServer((q, r) => {
    const parts = [];
    q.on("data", (c) => parts.push(c));
    q.on("end", async () => {
      const u = new URL(q.url, "http://x");
      if (u.pathname === "/v1/realtime/calls") {
        log.push({
          what: "start",
          engine: "direct",
          session: /name="session"\r\n\r\n([\s\S]*?)\r\n--/.exec(
            Buffer.concat(parts).toString(),
          )?.[1],
        });
        if (state.refuse.direct)
          return void r.writeHead(state.refuse.direct, { "content-type": "application/json" }).end(
            JSON.stringify({
              error: { code: "insufficient_quota", message: "You exceeded your current quota." },
            }),
          );
        const sdp =
          /name="sdp"\r\n\r\n([\s\S]*?)\r\n--/.exec(Buffer.concat(parts).toString())[1].trimEnd() +
          "\r\n";
        const id = `rtc_${++n}`;
        await new Promise((ok) => setTimeout(ok, state.callMs));
        const answer = await p
          .evaluate(([i, s, o]) => window.answer(i, s, o), [id, sdp, state.opts])
          .catch(() => null); // the test has closed the browser
        if (answer === null) return void r.destroy();
        return void r
          .writeHead(201, {
            location: `/v1/realtime/calls/${id}`,
            "content-type": "application/sdp",
          })
          .end(
            state.dead > 0 && state.dead--
              ? answer.replace(/^a=candidate.*\r\n/gm, "").replace(/ice-pwd:./, "ice-pwd:x")
              : answer,
          );
      }
      const hang = /\/v1\/realtime\/calls\/(rtc_\d+)\/hangup/.exec(u.pathname);
      if (hang) {
        log.push({ what: "hangup", id: hang[1] });
        // The last hang-up can arrive when the test has closed the browser.
        await p.evaluate((i) => window.hang(i), hang[1]).catch(() => undefined);
        return void r.writeHead(200).end("{}");
      }
      r.writeHead(404).end();
    });
  });
  const wss = new WebSocketServer({ noServer: true });
  server.on("upgrade", (q, s, h) => {
    const u = new URL(q.url, "http://x");
    if (u.pathname === "/v1/live/sessions" && state.refuse.gateway) {
      log.push({ what: "refused" });
      return s.end(
        `HTTP/1.1 ${state.refuse.gateway} No\r\nContent-Type: application/json\r\nConnection: close\r\n\r\n{"error":{"code":"model_not_enabled","message":"Live is not enabled for this workspace."}}`,
      );
    }
    setTimeout(() => wss.handleUpgrade(q, s, h, connected), state.socketMs);
    const connected = (ws) => {
      if (u.pathname === "/v1/realtime")
        return void socks.set(u.searchParams.get("call_id"), { ws, kind: "realtime" });
      const id = `live_${++n}`;
      ws.on("message", async (m) => {
        const e = JSON.parse(String(m));
        if (e.type !== "session.start") log.push({ what: e.type, id });
        if (e.type === "session.start") {
          log.push({ what: "start", engine: "gateway", session: JSON.stringify(e.session) });
          socks.set(id, { ws, kind: "live" });
          const sdp = await p.evaluate(
            ([i, x, o]) => window.answer(i, x, o),
            [id, e.transport.sdp, state.opts],
          );
          send(id, {
            type: "gateway.session.created",
            session: { id },
            transport: { type: "webrtc", sdp },
          });
          send(id, { type: "session.started", session: { id } });
        } else if (e.type === "session.close") {
          send(id, { type: "session.closed", usage: { seconds: 1 } });
          await p.evaluate((i) => window.hang(i), id);
          ws.close();
        }
      });
    };
  });
  await new Promise((r) => server.listen(port, "127.0.0.1", r));
  return {
    state,
    log,
    send,
    /** The service breaks off every talk. */
    drop: () => socks.forEach(({ ws }) => ws.close()),
    setOptions: (o) => {
      Object.assign(state.opts, o);
      return p.evaluate((x) => (window.behave = x), state.opts);
    },
    close: async () => {
      wss.close();
      server.close();
      await ctx.close();
    },
  };
}
