// A reply stream can end "successfully" (HTTP 200, `[DONE]`) without a single
// word of text: the model spent its token budget on reasoning, a safety filter
// emptied the answer, or the provider dropped the content. Typed or spoken, the
// user must never be left with a blank bubble and silence.

export const EMPTY_REPLY_MESSAGE =
  "I heard you, but I didn't get an answer back. Tap the mic or type your message to try again.";

/** True when a finished reply stream produced nothing that can be shown or spoken. */
export function isEmptyReply(text: string | null | undefined): boolean {
  return !text || text.trim().length === 0;
}

/** Added to an answer that the length limit has stopped in the middle, on the screen and aloud. */
export const CUT_REPLY_LINE = "…\n\nI had to stop there. Ask me to go on.";
