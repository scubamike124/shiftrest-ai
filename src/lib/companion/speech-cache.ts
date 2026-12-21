// LRU cache with in-flight de-duplication for TTS audio. Pure, no imports.
//
// The old prefetch stored its result in the cache only AFTER the request
// finished, and playOnce() looked at the cache only once: when the audio was
// still being fetched it started a second identical request (a full extra
// provider round trip, and double the provider characters). Here a request
// for a key that is already in flight joins that request instead.
//
// Aborting: the underlying request is aborted only when every consumer that
// joined it has aborted, so barge-in cancels it but one consumer leaving does
// not break another.

type Inflight<V> = {
  promise: Promise<V | null>;
  controller: AbortController;
  refs: number;
};

export class SpeechAudioCache<V> {
  private readonly store = new Map<string, V>();
  private readonly inflight = new Map<string, Inflight<V>>();

  private readonly max: number;

  constructor(max = 30) {
    this.max = max;
  }

  peek(key: string): V | undefined {
    const hit = this.store.get(key);
    if (hit === undefined) return undefined;
    this.store.delete(key);
    this.store.set(key, hit); // LRU touch
    return hit;
  }

  put(key: string, value: V): void {
    this.store.delete(key);
    this.store.set(key, value);
    while (this.store.size > this.max) {
      const first = this.store.keys().next().value;
      if (first === undefined) break;
      this.store.delete(first);
    }
  }

  /** Evicts an entry (e.g. a clip that turned out not to decode). */
  delete(key: string): void {
    this.store.delete(key);
  }

  get size(): number {
    return this.store.size;
  }

  get inflightCount(): number {
    return this.inflight.size;
  }

  /**
   * Cached value, or the in-flight request for `key`, or a new request made by
   * `loader`. A null result (nothing to play) is not cached.
   */
  async get(
    key: string,
    loader: (signal: AbortSignal) => Promise<V | null>,
    signal?: AbortSignal,
    /** Return false to hand the value to the caller without caching it under `key`. */
    cacheable: (v: V) => boolean = () => true,
  ): Promise<V | null> {
    const hit = this.peek(key);
    if (hit !== undefined) return hit;

    let entry = this.inflight.get(key);
    if (!entry) {
      const controller = new AbortController();
      const created: Inflight<V> = {
        controller,
        refs: 0,
        promise: loader(controller.signal)
          .then((v) => {
            if (v !== null && cacheable(v)) this.put(key, v);
            return v;
          })
          .finally(() => {
            if (this.inflight.get(key) === created) this.inflight.delete(key);
          }),
      };
      // The shared promise may reject with nobody left listening.
      created.promise.catch(() => undefined);
      this.inflight.set(key, created);
      entry = created;
    }

    const e = entry;
    e.refs++;
    return new Promise<V | null>((resolve, reject) => {
      let settled = false;
      const leave = () => {
        e.refs--;
        if (e.refs <= 0) {
          try {
            e.controller.abort();
          } catch {
            /* noop */
          }
          if (this.inflight.get(key) === e) this.inflight.delete(key);
        }
      };
      const onAbort = () => {
        if (settled) return;
        settled = true;
        leave();
        reject(new Error("aborted"));
      };
      if (signal) {
        if (signal.aborted) return onAbort();
        signal.addEventListener("abort", onAbort, { once: true });
      }
      e.promise.then(
        (v) => {
          if (settled) return;
          settled = true;
          signal?.removeEventListener("abort", onAbort);
          e.refs--;
          resolve(v);
        },
        (err) => {
          if (settled) return;
          settled = true;
          signal?.removeEventListener("abort", onAbort);
          e.refs--;
          reject(err);
        },
      );
    });
  }
}
