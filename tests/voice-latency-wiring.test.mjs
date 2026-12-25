// Issue #108: the timing marks and the adaptive recorder are wired where the
// stages really happen. Source-order checks (the stage order itself is proven
// by tests/voice-timing.test.ts and tests/mic-recorder.test.ts).
import assert from "node:assert/strict";
import test from "node:test";
import { read } from "./_ai-route-harness.mjs";

const companion = read("src/routes/companion.tsx");
const speak = read("src/lib/companion/speak.ts");
const mic = read("src/lib/voice/useMicRecorder.ts");
const at = (src, needle, from = 0) => {
  const i = src.indexOf(needle, from);
  assert.ok(i >= 0, `missing: ${needle}`);
  return i;
};

test("companion: STT and AI marks sit around the real calls, in order", () => {
  const sttStart = at(companion, 'markVoice("stt_request_start")');
  at(companion, 'aiFetch("/api/stt"', at(companion, "function requestTranscript("));
  const sttFetch = at(companion, "requestTranscript(blob as Blob", sttStart);
  const sttResp = at(companion, 'markVoice("stt_response")', sttFetch);
  const aiMark = at(companion, "voiceTiming.markAiRequest(", sttResp);
  const aiFetch = at(companion, 'aiFetch("/api/ai"', aiMark);
  const first = at(companion, 'markVoice("ai_first_token")', aiFetch);
  at(companion, 'markVoice("ai_done")', first);
});

test("speak: TTS request, clip received and first sound are marked, first sound only for the first chunk", () => {
  const req = at(speak, 'markVoice("tts_first_request")');
  const clip = at(speak, 'markVoice("tts_first_audio_byte")', req);
  const play = at(speak, 'markVoice("playback_start")', clip);
  const guard = speak.lastIndexOf("if (!speakingNow)", play);
  assert.ok(guard > 0 && play - guard < 120, "playback_start is inside the first-chunk branch");
});

test("recorder: uses the adaptive endpointer, trims silence, marks speech end and stop", () => {
  at(mic, "new Endpointer(");
  at(mic, "trimToSpeech(");
  at(mic, 'voiceTiming.beginTurn("tap", speechEndAt)');
  at(mic, 'voiceTiming.mark("recorder_stopped"');
  // the old fixed rule is gone
  assert.ok(!/sinceVoice > silenceMs/.test(mic));
});

test("companion keeps 2.2 s as the upper bound and the 15 s / 10 s limits", () => {
  assert.match(
    companion,
    /useMicRecorder\(\{\s*silenceMs: 2200,\s*maxMs: 15_000,\s*noSpeechMs: 10_000,\s*timing: true,/,
  );
});

test("the Companion UI is the original one: the only diagnostic is the ?voiceDebug=1 timing panel, hidden by default", () => {
  assert.doesNotMatch(companion, /va-voice-timing|va-local-speech|localLanguage/);
  // The panel renders only when the switch is on (useVoiceDebug: ?voiceDebug=1), never by default.
  assert.match(companion, /voiceDebug\.enabled && \(\s*<VoiceTimingReadout/);
  assert.doesNotMatch(companion, /longPress/, "no hidden long-press switch in the Companion");
  assert.match(companion, /<CompanionIntroSheet/);
  assert.match(companion, /<PilotPortrait[\s\S]*?size="xl"/);
});

test("the tap primes playback and both capture modes recover output during transcription", () => {
  assert.match(companion, /window.addEventListener\("pointerdown", onFirstGesture/);
  assert.match(companion, /if \(micTapRef.current \|\| micApiRef.current.getState\(\) !== "idle"\) return;/);
  assert.match(companion, /resumeReplyOutput\(\);\s*markVoice\("stt_request_start"\)/);
});

test("only the Companion records into the shared timing store (timing: true); other recorders do not", () => {
  assert.match(mic, /if \(!timing \|\| !hasVoiceRef\.current\) return;/);
  for (const f of ["src/routes/pilot.tsx", "src/components/sleep/VoiceCommandButton.tsx"]) {
    assert.ok(!/timing:\s*true/.test(read(f)), `${f} must not opt in`);
  }
});
