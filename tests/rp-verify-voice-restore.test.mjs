// Independent verification lane (22 Dec 2026): probes for the voice reply path and the Restore messages.
// Offline: transpiles real src modules, no browser, no network, no device. What these cannot show
// (audible playback, iOS audio session, the Swift plugins) is listed in docs/RELEASE-READINESS.md.
import assert from "node:assert/strict";
import { existsSync, readFileSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import test from "node:test";
import vm from "node:vm";

const require = createRequire(import.meta.url);
const ts = require("typescript");
const SRC = path.resolve(import.meta.dirname, "../src");
const cache = new Map();
const sandbox = vm.createContext({ console, URL, process: { env: {} } });
function resolve(spec, from) {
  const base = spec.startsWith("@/") ? path.join(SRC, spec.slice(2)) : path.resolve(from, spec);
  for (const f of [base, `${base}.ts`, `${base}.tsx`, path.join(base, "index.ts")])
    if (existsSync(f) && statSync(f).isFile()) return f;
  throw new Error(`cannot resolve ${spec}`);
}
function load(file) {
  if (cache.has(file)) return cache.get(file).exports;
  const module = { exports: {} };
  cache.set(file, module);
  const js = ts.transpileModule(readFileSync(file, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
  }).outputText;
  const req = (spec) => {
    if (spec.startsWith("@/") || spec.startsWith(".")) return load(resolve(spec, path.dirname(file)));
    throw new Error(`external import ${spec} in ${file}`);
  };
  vm.runInContext(`(function (exports, require, module) {${js}\n})`, sandbox)(module.exports, req, module);
  return module.exports;
}
const app = (p) => load(resolve(p, SRC));
const page = readFileSync(path.join(SRC, "routes/companion.tsx"), "utf8");
const restoreUi = readFileSync(path.join(SRC, "components/native/StoreKitRestore.tsx"), "utf8");

// ── An answer stream with no text must never end in a blank bubble and silence ───────────────────
test("isEmptyReply: nothing, whitespace and null are empty; any text is not", () => {
  const { isEmptyReply, EMPTY_REPLY_MESSAGE } = app("@/lib/companion/reply-guard");
  for (const t of ["", "   ", "\n\t ", null, undefined]) assert.equal(isEmptyReply(t), true, JSON.stringify(t));
  for (const t of ["Hi", " ok ", "😴"]) assert.equal(isEmptyReply(t), false, t);
  assert.ok(EMPTY_REPLY_MESSAGE.trim().length > 20, "the fallback is a real sentence");
  assert.doesNotMatch(EMPTY_REPLY_MESSAGE, /undefined|null|\bAPI\b|stream|token/i, "no jargon reaches the user");
});

test("companion.tsx: an empty finished stream shows, speaks and counts the failure, and ends hands-free", () => {
  const i = page.indexOf('emitDebug("ai-done"');
  assert.ok(i > 0, "stream end marker found");
  const block = page.slice(i, i + 900);
  assert.match(block, /isEmptyReply\(assistant\)/);
  assert.match(block, /content: EMPTY_REPLY_MESSAGE/, "visible message replaces the blank bubble");
  assert.match(block, /toast\.error\(/, "visible toast");
  assert.match(block, /replyFailedRef\.current = true/, "hands-free loop stops with its own message (replyDone ok=false)");
  assert.match(block, /track\(\{ event: "voice_turn_failed", stage: "ai" \}\)/);
  assert.match(block, /speakIfEnabled\(EMPTY_REPLY_MESSAGE\)/, "spoken too: a tap-to-talk user may not be looking");
  // The check sits after the flush of the speech chunker, so a reply that did stream is never replaced.
  assert.ok(page.lastIndexOf("speakChunks(chunker.flush())", i) > 0);
});

// ── Every branch of a voice turn ends in something the user can see or hear ──────────────────────
test("handleSend: each assistant reply it writes is spoken, narrated by an action, or a visible failure", () => {
  const start = page.indexOf("async function handleSend(");
  const end = page.indexOf("function handleStop()");
  const body = page.slice(start, end);
  const sets = [...body.matchAll(/setMessages\(\[\.\.\.baseMessages, \{ role: "assistant", content: ([^}]+?) \}\]\)/g)];
  assert.ok(sets.length >= 5, `found ${sets.length} reply writes`);
  for (const m of sets) {
    const near = body.slice(m.index, m.index + 700);
    const spoken = /speakIfEnabled\(|speakQueued\(|speakChunks\(/.test(near);
    const failure = /replyFailedRef\.current = true/.test(near);
    const streaming = m[1].trim() === "assistant" || m[1].trim() === '""';
    const action = /actionDone|runAction\(/.test(body.slice(m.index - 200, m.index + 200));
    assert.ok(spoken || failure || streaming || action, `silent reply write: ${m[1]}`);
  }
});

test("a tap-to-talk turn is sent through handleSend with the microphone flag and a loop-aware reply wait", () => {
  assert.match(page, /await handleSendRef\.current\(undefined, heard, true\)/);
  assert.match(page, /loop\.replyDone\(speechOutstandingRef\.current, !replyFailedRef\.current, replyFailReasonRef\.current\)/);
  assert.match(page, /replyFailedRef\.current = false;\s*replyFailReasonRef\.current = "error";\s*await handleSendRef/, "the failure flag is cleared per turn");
});

test("TTS failure is visible: failed status raises the badge, the reason text and a tap-to-hear retry", () => {
  assert.match(page, /ttsBadgeLabel\(voiceFailReason\)/);
  assert.match(page, /ttsReasonMessage\(voiceSkipped\.replace\(/);
  assert.match(page, /autoplay_blocked \/ playback_error \/ tts_\*: this tap IS the user gesture/);
  assert.match(page, /if \(loop\.active\) loop\.stop\("error"\)/, "hands-free never keeps a hot mic around failed audio");
});

// ── Restore: the message follows the cause ───────────────────────────────────────────────────────
test("restoreFailureMessage names the cause and never blames the user's subscription for a server state", () => {
  const m = app("@/lib/entitlements/restore-messages");
  assert.equal(m.restoreFailureMessage(404), m.RESTORE_NOT_AVAILABLE, "server not switched on yet");
  assert.equal(m.restoreFailureMessage(503), m.RESTORE_NOT_AVAILABLE);
  assert.equal(m.restoreFailureMessage(429), m.RESTORE_RATE_LIMITED);
  assert.equal(m.restoreFailureMessage(401), m.RESTORE_SIGN_IN_AGAIN);
  for (const s of [422, 400, 500, null]) assert.equal(m.restoreFailureMessage(s), m.RESTORE_UNVERIFIED, String(s));
  assert.doesNotMatch(m.RESTORE_NOT_AVAILABLE, /support/i);
  assert.doesNotMatch(m.RESTORE_RATE_LIMITED + m.RESTORE_SIGN_IN_AGAIN + m.RESTORE_NOT_AVAILABLE, /\$|price|subscribe|buy/i, "no purchase wording in the app");
});

test("StoreKitRestore passes the HTTP status to the message; the observer (non-restore) stays silent", () => {
  assert.match(restoreUi, /failedStatus = response\.status/);
  assert.match(restoreUi, /setMessage\(restoreFailureMessage\(failedStatus\)\)/);
  assert.match(restoreUi, /version === generation\.current && restore\)/, "only an explicit Restore shows a failure");
  assert.match(restoreUi, /await client\.invalidateQueries\(\{ queryKey: \["subscription-state"\] \}\)/);
  assert.match(restoreUi, /status\.sandbox === true/, "sandbox never changes the live plan");
});
