import { useEffect, useRef, useState } from "react";
import { appleSpeech, LocalMic } from "./native-recognition";
import { MIC_START_FAILED_MESSAGE, type MicState, type useMicRecorder } from "./useMicRecorder";

// A recording uses exactly one microphone owner. Only a pre-capture
// "unavailable" response may choose the existing recorder.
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
    nativeListening: () => native.current?.capturePending === true,
    async start(cb: NonNullable<Parameters<typeof web.start>[0]>) {
      if (["requesting", "listening", "encoding"].includes(getState())) return;
      const bridge = appleSpeech();
      if (!bridge || web.reserved || preferWeb.current) {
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
      );
      native.current = rec;
      const result = await rec.start(cb, navigator.language || "en-US");
      if (result === "fallback" && generation.current === id && allowed()) {
        preferWeb.current = true;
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
