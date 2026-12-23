// Default-OFF switch for on-device speech recognition in Companion TAP turns, plus counts of what
// happened (numbers only: no audio, no words) for the ?voiceDebug=1 panel.
//
// Why a flag: the RestPilotRecognition plugin is in iOS build 10 but has never run on a device.
// The owner turns it on for ONE device test from the voice timing panel (open the Companion with
// ?voiceDebug=1, tick "Try on-device speech recognition"). Any native fault switches this page
// back to the network /api/stt path for the rest of the visit (see useCompanionMic), whatever the
// flag says. The flag is a per-device convenience (localStorage, may be unavailable): off then.
//
// Pure + dependency-free (storage is injected) so plain `node` / `bun` tests load it.

export const NATIVE_STT_KEY = "restpilot:native-stt";

type KV = Pick<Storage, "getItem" | "setItem" | "removeItem">;
const defaultStorage = (): KV | null => {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null; // accessing localStorage can throw when site data is blocked
  }
};

/** True only when the owner switched it on. Missing, blocked or unreadable storage = off. */
export function readNativeSttFlag(storage: KV | null = defaultStorage()): boolean {
  try {
    return storage?.getItem(NATIVE_STT_KEY) === "1";
  } catch {
    return false;
  }
}

/** Returns whether the value could be stored (false: blocked storage; the switch then stays off). */
export function writeNativeSttFlag(on: boolean, storage: KV | null = defaultStorage()): boolean {
  try {
    if (!storage) return false;
    if (on) storage.setItem(NATIVE_STT_KEY, "1");
    else storage.removeItem(NATIVE_STT_KEY);
    return true;
  } catch {
    return false;
  }
}

/**
 * Which recogniser a tap may use. "native" only when ALL hold: the caller asked for it (tap turns;
 * hands-free restarts never do), the default-OFF flag is on, no native fault happened earlier in
 * this visit, and the trusted iPhone bridge exists. Anything else is the network recorder.
 */
export function pickCapturePath(i: {
  asked: boolean | undefined;
  flagOn: boolean;
  faulted: boolean;
  bridge: boolean;
}): "native" | "web" {
  return i.asked === true && i.flagOn && !i.faulted && i.bridge ? "native" : "web";
}

export type NativeSttStats = {
  /** Taps whose words came from the on-device recogniser. */
  used: number;
  /** Taps handed to the network path before any recording (unavailable, or a native fault). */
  fellBack: number;
  /** Faults by where they happened. */
  faults: { prepare: number; begin: number; capture: number; finish: number };
  /** True once a fault made this page use the network path for the rest of the visit. */
  networkOnly: boolean;
};

export function createNativeSttStats() {
  const fresh = (): NativeSttStats => ({
    used: 0,
    fellBack: 0,
    faults: { prepare: 0, begin: 0, capture: 0, finish: 0 },
    networkOnly: false,
  });
  let stats = fresh();
  let ver = 0;
  const listeners = new Set<() => void>();
  const bump = () => {
    stats = { ...stats, faults: { ...stats.faults } }; // a new object for useSyncExternalStore
    ver++;
    for (const l of [...listeners]) {
      try {
        l();
      } catch {
        /* a broken listener must not break voice */
      }
    }
  };
  return {
    get: () => stats,
    version: () => ver,
    subscribe(fn: () => void) {
      listeners.add(fn);
      return () => {
        listeners.delete(fn);
      };
    },
    noteUsed() {
      stats.used++;
      bump();
    },
    noteFellBack() {
      stats.fellBack++;
      bump();
    },
    noteFault(stage: keyof NativeSttStats["faults"]) {
      stats.faults[stage]++;
      stats.networkOnly = true;
      bump();
    },
    reset() {
      stats = fresh();
      bump();
    },
  };
}

/** The page-wide counts the voice timing panel shows. */
export const nativeSttStats = createNativeSttStats();
