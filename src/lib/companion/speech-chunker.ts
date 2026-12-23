// Sentence chunking for the Companion's spoken replies.
//
// Pure text in, chunks out, no imports, so it is unit-tested directly
// (tests/speech-gapless.test.mjs) and also runs inside the streaming reply
// loop in routes/companion.tsx.
//
// Why this exists: the old streaming flush only cut a chunk when the FIRST
// sentence in the buffer was already >= 220 characters, so for ordinary short
// replies nothing was spoken until the whole LLM reply had arrived, and then
// every sentence became its own serial TTS request. Now a chunk is flushed the
// moment its sentence is final, the first chunk is small (fast first audio)
// and later chunks are one sentence each (short sentences are merged so we do
// not fire a request for "Sure.").
//
// Boundary rules follow DateWise's SpeechText.streamingPrefix (the proven
// design): a boundary only counts once the first character of the NEXT
// sentence has arrived, never inside "3.5", "Dr.", "e.g." or a list number,
// and a long sentence is cut at a clause (comma, semicolon, colon, dash).
// Implemented by scanning instead of regex look-behind, because iOS < 16.4
// throws a SyntaxError at module load on look-behind.

export type SpeechChunk = {
  text: string;
  /** Extra silence to leave after this chunk. 0 inside a paragraph: the TTS
   *  clip already carries its own natural trailing pause. */
  pauseAfterMs: number;
};

export type ChunkerOptions = {
  /** The first chunk may be this short (fast first audio). */
  firstMinChars?: number;
  /** Later chunks are merged with the following sentence until they reach this. */
  minChars?: number;
  maxChars?: number;
  /** The first chunk is capped lower so the first request is small and fast. */
  firstMaxChars?: number;
  /**
   * A first sentence at most this much over `firstMaxChars` is kept whole: cutting it
   * would leave a few-word tail ("of tea.") that costs its own request and breaks the
   * sentence for no gain in time to first sound.
   */
  firstSliverChars?: number;
  paragraphPauseMs?: number;
  clauseMinChars?: number;
  clauseTailMinChars?: number;
};

export const CHUNKER_DEFAULTS: Required<ChunkerOptions> = {
  firstMinChars: 14,
  minChars: 40,
  maxChars: 200,
  // Time to first sound is dominated by the first TTS clip (the page waits for the
  // whole mp3), so the first chunk is kept near 70 characters (it was 120).
  firstMaxChars: 70,
  firstSliverChars: 12,
  paragraphPauseMs: 220,
  clauseMinChars: 40,
  clauseTailMinChars: 25,
};

type Seg = { text: string; hard: boolean };

const ABBREVIATIONS = new Set([
  "mr",
  "mrs",
  "ms",
  "dr",
  "prof",
  "sr",
  "jr",
  "st",
  "mt",
  "vs",
  "inc",
  "ltd",
  "approx",
  "e.g",
  "i.e",
  "a.m",
  "p.m",
  "u.s",
  "u.k",
]);

// CJK sentence enders end a sentence without a following space.
const isCjkTerm = (c: string) => c === "\u3002" || c === "\uff01" || c === "\uff1f";
const isTerm = (c: string) => c === "." || c === "!" || c === "?" || c === "\u2026";
const isCloser = (c: string) =>
  c === '"' ||
  c === "'" ||
  c === "\u201d" ||
  c === "\u2019" ||
  c === ")" ||
  c === "]" ||
  c === "*" ||
  c === "_";
const isSpace = (c: string) =>
  c === " " || c === "\t" || c === "\n" || c === "\r" || c === "\u00a0";
const hasWordChar = (s: string) => /[A-Za-z0-9\u00C0-\uFFFF]/.test(s);

function isListStart(text: string, j: number): boolean {
  return /^(?:[-*+\u2022]\s|\d{1,2}[.)]\s|#{1,6}\s)/.test(text.slice(j, j + 8));
}

/** Is the "." at index i (followed by whitespace and the char `next`) a real sentence end? */
function isSentenceDot(text: string, segStart: number, i: number, next: string): boolean {
  // "approx. five", "e.g. this", "a.m. tomorrow": a lower-case continuation.
  if (/[a-z\u00e0-\u00ff]/.test(next)) return false;
  // Abbreviation directly before the dot.
  let s = i;
  while (s > segStart && /[A-Za-z.]/.test(text[s - 1])) s--;
  const word = text.slice(s, i).replace(/^\.+/, "").toLowerCase();
  if (ABBREVIATIONS.has(word)) return false;
  // List number at the start of a segment: "1." / "12)".
  if (/^\d{1,2}$/.test(text.slice(segStart, i).trim())) return false;
  return true;
}

/**
 * Cuts `text` into complete segments (sentences / paragraphs). With
 * `final` false, a trailing sentence whose boundary is not yet certain is left
 * in `rest` for the next call.
 */
function scanSegments(text: string, final: boolean): { segs: Seg[]; rest: string } {
  const segs: Seg[] = [];
  const n = text.length;
  let segStart = 0;
  let i = 0;
  const pushSeg = (end: number, hard: boolean) => {
    const t = text.slice(segStart, end).replace(/\s+/g, " ").trim();
    if (t) segs.push({ text: t, hard });
    else if (hard && segs.length) segs[segs.length - 1].hard = true;
  };
  while (i < n) {
    const c = text[i];
    if (c === "\n") {
      let j = i + 1;
      let newlines = 1;
      while (j < n && isSpace(text[j])) {
        if (text[j] === "\n") newlines++;
        j++;
      }
      if (newlines >= 2) {
        pushSeg(i, true);
        segStart = j;
        i = j;
        continue;
      }
      if (j >= n || (n - j < 4 && !final)) {
        if (!final) break;
        i = j;
        continue;
      }
      if (isListStart(text, j)) {
        pushSeg(i, true);
        segStart = j;
        i = j;
        continue;
      }
      i = j;
      continue;
    }
    if (isCjkTerm(c)) {
      let j = i + 1;
      while (
        j < n &&
        (isCjkTerm(text[j]) || isCloser(text[j]) || text[j] === "\u300d" || text[j] === "\u300f")
      )
        j++;
      let k = j;
      let newlines = 0;
      while (k < n && isSpace(text[k])) {
        if (text[k] === "\n") newlines++;
        k++;
      }
      pushSeg(j, newlines >= 2);
      segStart = k;
      i = k;
      continue;
    }
    if (isTerm(c)) {
      let j = i + 1;
      while (j < n && (isTerm(text[j]) || isCloser(text[j]))) j++;
      if (j >= n) break;
      let k = j;
      let newlines = 0;
      while (k < n && isSpace(text[k])) {
        if (text[k] === "\n") newlines++;
        k++;
      }
      if (k === j) {
        // "3.5", "e.g.", "U.S.": no space, not a boundary.
        i = j;
        continue;
      }
      if (k >= n) break;
      if (
        (c === "." || c === "\u2026") &&
        newlines < 2 &&
        !isSentenceDot(text, segStart, i, text[k])
      ) {
        i = k;
        continue;
      }
      pushSeg(j, newlines >= 2);
      segStart = k;
      i = k;
      continue;
    }
    i++;
  }
  if (final) {
    pushSeg(n, false);
    return { segs, rest: "" };
  }
  return { segs, rest: text.slice(segStart) };
}

/** Cuts a sentence longer than `max` at clause punctuation, else at a space. */
export function splitLong(
  text: string,
  max: number,
  clauseMin: number,
  clauseTail: number,
): string[] {
  if (text.length <= max) return [text];
  const pieces: string[] = [];
  let rest = text;
  while (rest.length > max) {
    let cut = -1;
    const re = /[,;:\u2014\u2013]\s+|[\uff0c\u3001\uff1b\uff1a]\s*/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(rest)) !== null) {
      const end = m.index + m[0].length;
      if (end > max) break;
      if (end >= clauseMin && rest.length - end >= clauseTail) cut = end;
    }
    if (cut < 0) {
      // Soft cut at whitespace first (never inside a URL or a word); only unspaced
      // text (CJK, a very long token) gets a hard cut, and never between surrogates.
      cut = rest.lastIndexOf(" ", max);
      if (cut < clauseMin) {
        const fwd = rest.indexOf(" ", max);
        cut = fwd !== -1 && fwd <= max + 80 ? fwd : max;
        const code = rest.charCodeAt(cut - 1);
        if (code >= 0xd800 && code <= 0xdbff) cut -= 1;
      }
    }
    pieces.push(rest.slice(0, cut).trim());
    rest = rest.slice(cut).trim();
  }
  if (rest) pieces.push(rest);
  return pieces;
}

/**
 * Incremental chunker for a reply that is still streaming in. `push()` returns
 * the chunks that became final; `flush()` returns whatever is left at the end.
 */
export class StreamingChunker {
  private readonly o: Required<ChunkerOptions>;
  private buf = "";
  private acc = "";
  private carry = "";
  private emitted = 0;

  constructor(options: ChunkerOptions = {}) {
    this.o = { ...CHUNKER_DEFAULTS, ...options };
  }

  push(delta: string, final = false): SpeechChunk[] {
    this.buf += delta;
    return this.drain(final);
  }

  flush(): SpeechChunk[] {
    return this.drain(true);
  }

  /** Number of chunks emitted so far. */
  get count(): number {
    return this.emitted;
  }

  private drain(final: boolean): SpeechChunk[] {
    const { segs, rest } = scanSegments(this.buf, final);
    this.buf = rest;
    const out: SpeechChunk[] = [];
    for (const seg of segs) this.take(seg, out);
    if (final) {
      if (this.carry) {
        this.acc = this.acc ? `${this.acc} ${this.carry}` : this.carry;
        this.carry = "";
      }
      this.emit(out, 0);
    }
    return out;
  }

  private emit(out: SpeechChunk[], pauseAfterMs: number) {
    const text = this.acc.trim();
    this.acc = "";
    if (!text) return;
    out.push({ text, pauseAfterMs });
    this.emitted++;
  }

  private take(seg: Seg, out: SpeechChunk[]) {
    let text = seg.text;
    // Punctuation-only segments ("…") are glued onto the next sentence.
    if (!hasWordChar(text)) {
      this.carry = this.carry ? `${this.carry} ${text}` : text;
      if (seg.hard && this.acc) this.emit(out, this.o.paragraphPauseMs);
      return;
    }
    if (this.carry) {
      text = `${this.carry} ${text}`;
      this.carry = "";
    }
    const o = this.o;
    const first = this.emitted === 0;
    const cap = () => (this.emitted === 0 ? o.firstMaxChars + o.firstSliverChars : o.maxChars);
    let pieces: string[];
    if (!first) {
      pieces = splitLong(text, o.maxChars, o.clauseMinChars, o.clauseTailMinChars);
    } else if (text.length <= o.firstMaxChars + o.firstSliverChars) {
      pieces = [text];
    } else {
      // Only the HEAD is cut to the small first cap; the rest of a long first sentence
      // is cut like any later chunk (not into a run of 70-character requests).
      const head = splitLong(text, o.firstMaxChars, o.clauseMinChars, o.clauseTailMinChars)[0];
      const tail = text.slice(head.length).trim();
      pieces = [head];
      if (tail) pieces.push(...splitLong(tail, o.maxChars, o.clauseMinChars, o.clauseTailMinChars));
    }
    for (let idx = 0; idx < pieces.length; idx++) {
      const piece = pieces[idx];
      if (this.acc && this.acc.length + 1 + piece.length > cap()) this.emit(out, 0);
      this.acc = this.acc ? `${this.acc} ${piece}` : piece;
      const last = idx === pieces.length - 1;
      const threshold = this.emitted === 0 ? o.firstMinChars : o.minChars;
      if (!last) this.emit(out, 0);
      else if (seg.hard) this.emit(out, o.paragraphPauseMs);
      else if (this.acc.length >= threshold) this.emit(out, 0);
    }
  }
}

/** Chunks a complete text (not streaming). */
export function planChunks(text: string, options: ChunkerOptions = {}): SpeechChunk[] {
  const c = new StreamingChunker(options);
  return [...c.push(text), ...c.flush()];
}
