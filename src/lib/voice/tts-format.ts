// Which audio format a TTS answer really is. Pure + dependency-free (no React, no Supabase), so the
// server route (api/tts.ts) and the page (companion/tts-fetch.ts) share ONE definition and plain
// `bun` / `node` tests can load it.
//
// Why: the page can only start playing a reply before the whole clip has arrived if the audio is
// RAW PCM (decodable sample by sample). Whether the Lovable gateway honours
// `response_format: "pcm"` is UNVERIFIED, so the route never assumes it: it classifies what the
// gateway really answered (content type first, then the first bytes) and tells the page through the
// `x-tts-format` response header. A mp3 / wav / unrecognised answer simply takes the existing
// whole-clip path; nothing here can make a reply fail that worked before.

/** Response header our own /api/tts sets: what the body is. Absent = treat as a whole mp3 clip. */
export const TTS_FORMAT_HEADER = "x-tts-format";

/** OpenAI's documented raw PCM: 24 kHz, signed 16-bit little-endian, mono, no header. */
export const PCM_DEFAULT_RATE = 24000;

export type TtsFormat =
  | { kind: "mp3" }
  | { kind: "wav" }
  | { kind: "pcm"; rate: number }
  | { kind: "other" };

export function formatHeaderValue(f: TtsFormat): string {
  return f.kind === "pcm" ? `pcm;rate=${f.rate}` : f.kind;
}

/** Parses `x-tts-format`. null = header absent or not understood (the caller uses the mp3 path). */
export function parseFormatHeader(value: string | null | undefined): TtsFormat | null {
  if (!value) return null;
  const v = value.trim().toLowerCase();
  if (v === "mp3") return { kind: "mp3" };
  if (v === "wav") return { kind: "wav" };
  if (v === "other") return { kind: "other" };
  const m = /^pcm(?:;\s*rate=(\d{4,6}))?$/.exec(v);
  if (!m) return null;
  const rate = m[1] ? Number(m[1]) : PCM_DEFAULT_RATE;
  if (!Number.isFinite(rate) || rate < 8000 || rate > 96000) return null;
  return { kind: "pcm", rate };
}

export type SniffedAudio = "mp3" | "wav" | "ogg" | "flac" | "unknown";

/**
 * What the first bytes look like. MP3 needs a real frame header (not just 0xFF 0xE?) because raw
 * PCM can legitimately start with such a pair.
 */
export function sniffAudioBytes(b: Uint8Array): SniffedAudio {
  if (b.length >= 3 && b[0] === 0x49 && b[1] === 0x44 && b[2] === 0x33) return "mp3"; // "ID3"
  if (b.length >= 4 && b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46)
    return "wav"; // "RIFF"
  if (b.length >= 4 && b[0] === 0x4f && b[1] === 0x67 && b[2] === 0x67 && b[3] === 0x53)
    return "ogg"; // "OggS"
  if (b.length >= 4 && b[0] === 0x66 && b[1] === 0x4c && b[2] === 0x61 && b[3] === 0x43)
    return "flac"; // "fLaC"
  if (b.length >= 3 && b[0] === 0xff && (b[1] & 0xe0) === 0xe0) {
    const version = (b[1] >> 3) & 3; // 1 is reserved
    const layer = (b[1] >> 1) & 3; // 0 is reserved
    const bitrate = b[2] >> 4; // 0xF is invalid
    const rate = (b[2] >> 2) & 3; // 3 is reserved
    if (version !== 1 && layer !== 0 && bitrate !== 0xf && rate !== 3) return "mp3";
  }
  return "unknown";
}

/**
 * Decides what the gateway's answer is, given what we asked for. `contentType` wins when it is
 * explicit; otherwise the first bytes; an unrecognisable body of a PCM request with a neutral
 * content type (missing / octet-stream / audio/pcm / L16) is PCM. Anything else is "other".
 */
export function classifyUpstreamAudio(o: {
  requested: "pcm" | "mp3";
  contentType: string | null | undefined;
  firstBytes: Uint8Array;
}): TtsFormat {
  const ct = (o.contentType ?? "").toLowerCase();
  const sniff = sniffAudioBytes(o.firstBytes);
  if (/mpeg|mp3/.test(ct) || sniff === "mp3") return { kind: "mp3" };
  if (/wav|wave/.test(ct) || sniff === "wav") return { kind: "wav" };
  if (sniff === "ogg" || sniff === "flac" || /ogg|opus|flac|aac/.test(ct)) return { kind: "other" };
  const rate = /rate=(\d{4,6})/.exec(ct);
  const neutral = ct === "" || /pcm|l16|octet-stream/.test(ct);
  if (o.requested === "pcm" && neutral) {
    return { kind: "pcm", rate: rate ? Number(rate[1]) : PCM_DEFAULT_RATE };
  }
  // We asked for mp3 and got something unrecognisable: leave it to the existing decoder path.
  return o.requested === "mp3" ? { kind: "mp3" } : { kind: "other" };
}
