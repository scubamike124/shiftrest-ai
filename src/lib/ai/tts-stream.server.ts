// A successful HTTP status alone does not mean the provider produced audio.
// Read only through the first nonempty chunk, then relay with backpressure.
export async function openAudioStream(
  upstream: Response,
  /** Sees the first non-empty chunk (to tell raw PCM from mp3) before it is relayed. */
  onFirstChunk?: (bytes: Uint8Array) => void,
): Promise<ReadableStream<Uint8Array> | null> {
  const type = (upstream.headers.get("content-type") || "").toLowerCase();
  const body = upstream.body;
  if (!body) return null;
  if (
    (type && !type.startsWith("audio/") && !type.startsWith("application/octet-stream")) ||
    upstream.headers.get("content-length") === "0"
  ) {
    void body.cancel().catch(() => undefined);
    return null;
  }

  const reader = body.getReader();
  let first = await reader.read();
  while (!first.done && !first.value.byteLength) first = await reader.read();
  if (first.done) return null;
  const bytes = first.value;
  try {
    onFirstChunk?.(bytes);
  } catch {
    /* a broken observer must not break the audio */
  }
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(bytes);
    },
    async pull(controller) {
      const next = await reader.read();
      if (next.done) controller.close();
      else controller.enqueue(next.value);
    },
    cancel(reason) {
      return reader.cancel(reason);
    },
  });
}
