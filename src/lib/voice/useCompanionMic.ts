import { useEffect, useRef, useState } from "react";
import { appleSpeech, LocalMic, type Recognizer } from "./native-recognition";
import { nativeSttStats, pickCapturePath, readNativeSttFlag } from "./native-stt-flag";
import { MIC_START_FAILED_MESSAGE, type MicState, type useMicRecorder } from "./useMicRecorder";

// A recording uses exactly one microphone owner. Ported from the StoreKit candidate line
// (codex/storekit-cutover, 73a18d1), changed so that on-device recognition is:
//  - opt-in PER CALL (`start(cb, { native: true })`): hands-free restarts never pass it;
//  - behind the default-OFF flag (native-stt-flag.ts) AND the trusted iOS bridge check;
//  - abandoned for the rest of the visit on ANY native fault (the network recorder takes over,
//    and a tap that had not started recording yet is handed to it at once).
export type StartOptions = { native?: boolean };

export function useCompanionMic(web: ReturnType<typeof useMicRecorder>, allowed: () => boolean) {
  const native = useRef<LocalMic | null>(null);
  const generation = useRef(0);
  const preferWeb = useRef(false);
  const [view, setView] = useState<{ state: MicState; level: number } | null>(null);
  function cancelLocal() {
    generation.current++;
    const previous = native.current;
    native.current = null;
    previous?.cancel();
  }
  useEffect(() => () => cancelLocal(), []);
  const getState = () => native.current?.state ?? web.getState();
  return {
    ...web,
    state: view?.state ?? web.state,
    error: view?.state === "error" ? MIC_START_FAILED_MESSAGE : web.error,
    level: view?.level ?? web.level,
    reserved: view ? view.state === "listening" : web.reserved,
    getState,
    async start(cb: NonNullable<Parameters<typeof web.start>[0]>, opts: StartOptions = {}) {
      if (["requesting", "listening", "encoding"].includes(getState())) return;
      let bridge: Recognizer | null = null;
      try {
        bridge = opts.native ? appleSpeech() : null;
      } catch {
        bridge = null; // a broken bridge check is "not available", never an error
      }
      const path = pickCapturePath({
        asked: opts.native,
        flagOn: readNativeSttFlag(),
        faulted: preferWeb.current,
        bridge: bridge !== null,
      });
      if (path === "web" || !bridge || web.reserved) {
        native.current = null;
        setView(null);
        return web.start(cb);
      }
      const id = ++generation.current;
      const rec = new LocalMic(
        bridge,
        () => id === generation.current && allowed(),
        (state, level) => {
          if (id === generation.current) setView({ state, level });
        },
        undefined,
        (stage) => {
          // Any native fault: the network recorder is used from now on in this visit.
          preferWeb.current = true;
          nativeSttStats.noteFault(stage);
        },
      );
      native.current = rec;
      const result = await rec.start((blob, meta) => {
        if (typeof meta.localText === "string") nativeSttStats.noteUsed();
        cb(blob, meta);
      }, navigator.language || "en-US");
      if (result === "fallback" && generation.current === id && allowed()) {
        preferWeb.current = true;
        nativeSttStats.noteFellBack();
        native.current = null;
        // If the system prompt spent the gesture, the next tap must open
        // WebKit synchronously. Never leave a muted microphone running.
        if (!navigator.userActivation?.isActive) {
          setView({ state: "error", level: 0 });
          return;
        }
        setView(null);
        await web.start(cb);
      }
    },
    stop: () => (native.current ? native.current.stop() : web.stop()),
    cancel: () => {
      cancelLocal();
      setView(null);
      web.cancel();
    },
    release: () => {
      cancelLocal();
      setView(null);
      web.release();
    },
  };
}
