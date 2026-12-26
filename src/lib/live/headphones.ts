/**
 * Tells when an audio device has disappeared (headphones taken off or out of reach). iOS goes on with
 * the sound of a call from the speaker then, for everybody around to hear.
 */
export function watchHeadphones(media: MediaDevices | undefined, onLost: () => void) {
  let known = 0;
  const count = async () => {
    try {
      const all = (await media?.enumerateDevices?.()) ?? [];
      return all.filter((d) => d.kind !== "videoinput").length;
    } catch {
      return 0; // not allowed to know
    }
  };
  /** Remembers what is there now; a browser tells it only once the microphone is allowed. */
  const look = async () => {
    known = await count();
  };
  const changed = async () => {
    const before = known;
    await look();
    if (known > 0 && known < before) onLost();
  };
  media?.addEventListener?.("devicechange", changed);
  return { look, stop: () => media?.removeEventListener?.("devicechange", changed) };
}
