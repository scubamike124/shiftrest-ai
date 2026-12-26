// An answer stream that ends with no text must never leave a blank bubble and silence
// (ported from the verification lane, without any StoreKit code).
import assert from "node:assert/strict";
import test from "node:test";
import { makeLoader, read } from "./_ai-route-harness.mjs";

const guard = () => makeLoader()("src/lib/companion/reply-guard.ts");
const page = read("src/routes/companion.tsx");

test("isEmptyReply: nothing, whitespace and null are empty; any text is not", () => {
  const { isEmptyReply, EMPTY_REPLY_MESSAGE } = guard();
  for (const t of ["", "   ", "\n\t ", null, undefined]) assert.equal(isEmptyReply(t), true, JSON.stringify(t));
  for (const t of ["Hi", " ok ", "😴"]) assert.equal(isEmptyReply(t), false, t);
  assert.ok(EMPTY_REPLY_MESSAGE.trim().length > 20);
  assert.doesNotMatch(EMPTY_REPLY_MESSAGE, /undefined|null|\bAPI\b|stream|token/i);
});

test("companion.tsx: an empty finished stream shows, speaks and counts the failure, and ends hands-free", () => {
  const i = page.indexOf('emitDebug("ai-done"');
  assert.ok(i > 0);
  const block = page.slice(i, page.indexOf("} catch (e)", i));
  assert.match(block, /isEmptyReply\(assistant\)/);
  assert.match(block, /content: EMPTY_REPLY_MESSAGE/);
  assert.doesNotMatch(block, /toast\./, "one notice: the chat line");
  assert.match(block, /replyFailedRef\.current = true/);
  assert.match(block, /speakIfEnabled\(EMPTY_REPLY_MESSAGE, \{ deviceOnly: true \}\)/);
  assert.ok(page.lastIndexOf("speakChunks(chunker.flush())", i) > 0, "after the chunker flush: a streamed reply is never replaced");
});

test("an answer stopped by the length limit gets the closing line, on both Companion pages", () => {
  assert.match(guard().CUT_REPLY_LINE, /I had to stop there\. Ask me to go on\./);
  for (const f of ["src/routes/companion.tsx", "src/components/companion/LiveCompanion.tsx"]) {
    const src = read(f);
    assert.match(src, /finish_reason === "length"\) cut = true/, f);
    assert.match(src, /speakChunks\(chunker\.push\(CUT_REPLY_LINE\)\)/, f);
  }
});
