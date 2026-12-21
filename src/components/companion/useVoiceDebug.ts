// Open/close state of the on-device voice timing readout (issue #108).
// `?voiceDebug=1` in the address, or a long press (about a second and a half) on the voice
// status line. Remembered for the browser tab only (sessionStorage).

import { useCallback, useEffect, useRef, useState } from "react";

const SESSION_KEY = "restpilot:voice-debug";
export const LONG_PRESS_MS = 1500;

/** `?voiceDebug=1` (or `=true`) in a location.search string. */
export function isVoiceDebugQuery(search: string): boolean {
  try {
    const v = new URLSearchParams(search).get("voiceDebug");
    return v === "1" || v === "true";
  } catch {
    return false;
  }
}

/** Open/close state of the readout, plus the long-press handlers for the status line. */
export function useVoiceDebug() {
  const [enabled, setEnabled] = useState(false);
  useEffect(() => {
    try {
      if (isVoiceDebugQuery(window.location.search)) {
        setEnabled(true);
        try {
          sessionStorage.setItem(SESSION_KEY, "1");
        } catch {
          /* storage blocked: the readout then lasts for this page only */
        }
        return;
      }
      if (sessionStorage.getItem(SESSION_KEY) === "1") setEnabled(true);
    } catch {
      /* no window / storage */
    }
  }, []);

  const set = useCallback((next: boolean) => {
    setEnabled(next);
    try {
      if (next) sessionStorage.setItem(SESSION_KEY, "1");
      else sessionStorage.removeItem(SESSION_KEY);
    } catch {
      /* ignore */
    }
  }, []);

  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const clear = useCallback(() => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
  }, []);
  useEffect(() => clear, [clear]);
  const longPress = {
    onPointerDown: () => {
      clear();
      timer.current = setTimeout(() => {
        timer.current = null;
        setEnabled((cur) => {
          const next = !cur;
          try {
            if (next) sessionStorage.setItem(SESSION_KEY, "1");
            else sessionStorage.removeItem(SESSION_KEY);
          } catch {
            /* ignore */
          }
          return next;
        });
      }, LONG_PRESS_MS);
    },
    onPointerUp: clear,
    onPointerLeave: clear,
    onPointerCancel: clear,
  };
  return { enabled, setEnabled: set, longPress };
}
