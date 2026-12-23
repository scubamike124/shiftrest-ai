// On-device voice timing readout (issue #108). Hidden unless the owner opens it:
// `?voiceDebug=1` in the address, or a long press (about one second) on the
// voice status line under the avatar. Shows, per stage, the last turn and the
// p50 / p95 of this page session, plus a one-line "time to first sound".
//
// Numbers only (see lib/companion/voice-timing.ts): no audio, no transcript, no
// reply text. Nothing here is sent anywhere.

import { useState, useSyncExternalStore } from "react";
import {
  evaluatePass,
  latencySummary,
  medianByKind,
  readoutRows,
  summaryLine,
  turnCounts,
  turnTable,
  voiceTiming,
  type EndReason,
  type TurnKind,
} from "@/lib/companion/voice-timing";
import { BUILD_COMMIT, BUILD_ID } from "@/lib/build-info";
import { micDiag } from "@/lib/voice/mic-diagnostics";
import {
  nativeSttStats,
  readNativeSttFlag,
  writeNativeSttFlag,
} from "@/lib/voice/native-stt-flag";

const sec = (ms: number | null) => (ms === null ? "—" : `${(ms / 1000).toFixed(2)}`);

const KIND_LABEL: Record<TurnKind, string> = {
  tap: "tap to talk",
  hands_free: "hands-free",
  typed: "typed",
};
const END_LABEL: Record<EndReason, string> = {
  silence: "stopped on silence",
  no_speech: "no speech",
  max_length: "hit the maximum length",
  manual: "you tapped stop",
};

export function VoiceTimingReadout({ onClose }: { onClose: () => void }) {
  const version = useSyncExternalStore(
    voiceTiming.subscribe,
    voiceTiming.version,
    voiceTiming.version,
  );
  // Recomputed whenever the store changes.
  void version;
  const turns = voiceTiming.turns();
  const rows = readoutRows(turns).filter((r) => r.n > 0 || r.id === "time_to_first_sound");
  const last = turns.length ? turns[turns.length - 1] : null;
  const summary = latencySummary(turns);
  const table = turnTable(turns);
  const counts = turnCounts(turns);
  const kinds = medianByKind(turns);
  const pass = evaluatePass(turns);
  const tts = voiceTiming.ttsCounters();
  // On-device speech recognition test switch (default OFF; this panel is the only place it shows).
  useSyncExternalStore(nativeSttStats.subscribe, nativeSttStats.version, nativeSttStats.version);
  const native = nativeSttStats.get();
  const [nativeOn, setNativeOn] = useState(() => readNativeSttFlag());
  // Microphone numbers (only collected while this panel is on): see lib/voice/mic-diagnostics.ts.
  useSyncExternalStore(micDiag.subscribe, micDiag.version, micDiag.version);
  const mic = micDiag.get();
  const dash = (v: unknown) => (v === null || v === undefined ? "—" : String(v));

  return (
    <section
      aria-label="Voice timing (debug)"
      className="mt-3 rounded-md border border-border/60 bg-card/60 p-3 text-xs text-foreground"
    >
      <div className="flex items-start justify-between gap-2">
        <h2 className="font-sans text-xs font-semibold">Voice timing</h2>
        <div className="flex gap-2">
          <button
            type="button"
            onClick={() => voiceTiming.clear()}
            className="rounded border border-border/60 px-2 py-0.5"
          >
            Clear
          </button>
          <button
            type="button"
            onClick={onClose}
            className="rounded border border-border/60 px-2 py-0.5"
          >
            Hide
          </button>
        </div>
      </div>
      <p className="mt-1 font-medium" data-testid="voice-timing-summary">
        {summaryLine(turns)}
      </p>
      <p
        className={`mt-1 font-semibold ${
          pass.status === "pass"
            ? "text-emerald-400"
            : pass.status === "fail"
              ? "text-red-400"
              : "text-muted-foreground"
        }`}
        data-testid="voice-timing-pass"
      >
        Target: {pass.line}
      </p>
      <p className="text-[10px] text-muted-foreground" data-testid="voice-timing-pass-rule">
        PASS = median of {pass.needed} warm hands-free turns in a row ≤ 3 s, p90 ≤ 4 s, no "one
        moment" cue. The first turn of a visit and tap / typed turns are not counted.
      </p>
      <p className="mt-1 tabular-nums text-[11px]" data-testid="voice-timing-build">
        Build {BUILD_COMMIT} ({BUILD_ID}) · reply audio: streamed {tts.streamed}, whole clip{" "}
        {tts.wholeClip}, gaps while streaming {tts.gaps}
        {last?.ttsPath ? ` · last turn: ${last.ttsPath === "pcm_stream" ? "streamed PCM" : "whole mp3 clip"}` : ""}
        {last?.outputLatencyMs !== undefined ? ` · output latency ${last.outputLatencyMs} ms` : ""}
      </p>
      <p className="mt-1" data-testid="voice-timing-last10">
        {summary.n === 0 ? (
          "Last 10 turns: none yet. Speak a few turns, then read this."
        ) : (
          <>
            Last {summary.n} turn{summary.n === 1 ? "" : "s"}: median{" "}
            <strong>{sec(summary.median)} s</strong>, worst{" "}
            <strong>{sec(summary.worst)} s</strong>
            {" · "}
            <span className={summary.withinTarget ? "text-emerald-400" : "text-amber-300"}>
              {summary.withinTarget ? "median within" : "median over"} the{" "}
              {(summary.targetMs / 1000).toFixed(0)} s target
            </span>
            . Without the silence wait: median {sec(summary.medianAfterEndpoint)} s, worst{" "}
            {sec(summary.worstAfterEndpoint)} s.
          </>
        )}
      </p>
      <p className="mt-1" data-testid="voice-timing-counts">
        {counts.total === 0 ? (
          "No turns yet this visit."
        ) : (
          <>
            {counts.total} turn{counts.total === 1 ? "" : "s"} this visit: {counts.withSound} with a
            first sound, {counts.noSound} without (refused, silent, failed or abandoned). Tap{" "}
            {counts.byKind.tap}, hands-free {counts.byKind.hands_free}, typed {counts.byKind.typed}.
            Speech to text: on-device {counts.nativeStt}, network {counts.networkStt}. "One moment"
            cue spoken in {counts.lateCue}.
          </>
        )}
      </p>
      {(kinds.tap || kinds.hands_free) && (
        <p className="mt-1" data-testid="voice-timing-kinds">
          Median to first sound:{" "}
          {kinds.tap ? `tap ${sec(kinds.tap.median)} s (${kinds.tap.n})` : "tap none"}
          {" · "}
          {kinds.hands_free
            ? `hands-free ${sec(kinds.hands_free.median)} s (${kinds.hands_free.n})`
            : "hands-free none"}
        </p>
      )}
      <div className="mt-2 rounded border border-border/60 p-2" data-testid="mic-diagnostics">
        <p className="font-medium">Microphone</p>
        <p className="mt-1 tabular-nums text-[11px]">
          Audio context {dash(mic.ctxBefore)} → {dash(mic.ctxAfter)}
          {mic.resumeRetried ? " (resumed twice)" : ""}
          {mic.resumeError ? ` · resume error: ${mic.resumeError}` : ""}
        </p>
        <p className="tabular-nums text-[11px]">
          Track {dash(mic.trackReadyState)}, muted {dash(mic.trackMuted)}, enabled{" "}
          {dash(mic.trackEnabled)} · mic error {dash(mic.gumError)} · start failure{" "}
          {dash(mic.failure)}
        </p>
        <p className="tabular-nums text-[11px]">
          Frames {mic.frames} · level {mic.rms.toFixed(3)} · peak {mic.peak.toFixed(3)} · first frame{" "}
          {mic.firstFrameMs === null ? "—" : `${mic.firstFrameMs} ms`}
        </p>
        <p className="tabular-nums text-[11px]">
          Recording {dash(mic.blobBytes)} bytes · speech-to-text HTTP {dash(mic.sttStatus)}
        </p>
        <p className="mt-1 text-[10px] text-muted-foreground">
          Numbers and error names only. No audio and no words are stored or sent.
        </p>
      </div>
      <div className="mt-2 rounded border border-border/60 p-2" data-testid="native-stt-switch">
        <label className="flex items-start gap-2">
          <input
            type="checkbox"
            checked={nativeOn}
            onChange={(e) => {
              const on = e.target.checked;
              // Reflect what could really be stored: blocked storage keeps it off.
              setNativeOn(writeNativeSttFlag(on) ? on : false);
            }}
          />
          <span>
            Test on-device speech recognition (tap turns, iPhone app only; default off)
          </span>
        </label>
        <p className="mt-1 text-[10px] text-muted-foreground">
          Used {native.used} · handed to the network path {native.fellBack} · faults{" "}
          {native.faults.prepare + native.faults.begin + native.faults.capture + native.faults.finish}
          {native.networkOnly ? " · network path only for the rest of this visit" : ""}. Any fault
          switches this visit back to the network recogniser. Takes effect on the next tap.
        </p>
      </div>
      {table.length > 0 && (
        <table className="mt-2 w-full text-left tabular-nums" data-testid="voice-timing-turns">
          <caption className="sr-only">
            Seconds per stage for each of the last 10 turns: silence wait, speech to text, AI first
            word, first voice clip, decode and start, and time to first sound
          </caption>
          <thead>
            <tr className="text-muted-foreground">
              <th scope="col" className="py-0.5 pr-1 font-normal">
                #
              </th>
              <th scope="col" className="px-1 text-right font-normal">
                Wait
              </th>
              <th scope="col" className="px-1 text-right font-normal">
                STT
              </th>
              <th scope="col" className="px-1 text-right font-normal">
                AI
              </th>
              <th scope="col" className="px-1 text-right font-normal">
                Srv
              </th>
              <th scope="col" className="px-1 text-right font-normal">
                Voice
              </th>
              <th scope="col" className="px-1 text-right font-normal">
                Play
              </th>
              <th scope="col" className="px-1 text-right font-normal">
                Sound
              </th>
            </tr>
          </thead>
          <tbody>
            {table.map((r) => (
              <tr key={r.n}>
                <th scope="row" className="py-0.5 pr-1 font-normal">
                  {r.n}
                  <span className="sr-only"> {KIND_LABEL[r.kind]}</span>
                  {r.firstOfSession ? "¹" : ""}
                  {r.lateCue ? "²" : ""}
                  {r.ttsPath === "pcm_stream" ? "~" : ""}
                </th>
                <td className="px-1 text-right">{sec(r.endpoint)}</td>
                <td className="px-1 text-right">{sec(r.stt)}</td>
                <td className="px-1 text-right">{sec(r.aiFirstToken)}</td>
                <td className="px-1 text-right">{sec(r.ttsServerAnswer)}</td>
                <td className="px-1 text-right">{sec(r.tts)}</td>
                <td className="px-1 text-right">{sec(r.play)}</td>
                <td className="px-1 text-right font-semibold">{sec(r.firstSound)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <p className="mt-1 text-[10px] text-muted-foreground">
        Wait = silence wait before sending; STT = upload and speech to text; AI = until the first
        word; Srv = voice request until the server answered; Voice = first sentence audio playable
        (whole clip, or the first ~0.25 s when streamed); Play = decode and start; Sound = end of
        your speech to the first reply sound. ¹ first turn of this visit (not counted) · ² the "one
        moment" cue played (counts as a fail) · ~ streamed PCM.
      </p>
      {last && (
        <p className="mt-0.5 text-muted-foreground">
          Last turn #{last.n}: {KIND_LABEL[last.kind]}
          {last.endReason ? `, ${END_LABEL[last.endReason]}` : ""}
          {last.firstOfSession ? ", first of this visit" : ""}
        </p>
      )}
      <table className="mt-2 w-full text-left tabular-nums">
        <caption className="sr-only">
          Seconds per stage: last turn, median, 90th and 95th percentile
        </caption>
        <thead>
          <tr className="text-muted-foreground">
            <th scope="col" className="py-0.5 pr-2 font-normal">
              Stage (seconds)
            </th>
            <th scope="col" className="px-1 text-right font-normal">
              Last
            </th>
            <th scope="col" className="px-1 text-right font-normal">
              p50
            </th>
            <th scope="col" className="px-1 text-right font-normal">
              p90
            </th>
            <th scope="col" className="px-1 text-right font-normal">
              p95
            </th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.id} className={r.id === "time_to_first_sound" ? "font-semibold" : undefined}>
              <th scope="row" className="py-0.5 pr-2 font-normal">
                {r.label}
              </th>
              <td className="px-1 text-right">{sec(r.last)}</td>
              <td className="px-1 text-right">{sec(r.p50)}</td>
              <td className="px-1 text-right">{sec(r.p90)}</td>
              <td className="px-1 text-right">{sec(r.p95)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {last?.server && (
        <div className="mt-2 text-xs">
          Server detail within the last turn (seconds)
          {last.server.stt && <p>Transcription checks/upload {sec(last.server.stt.prepare)}
            {" · "}provider {sec(last.server.stt.upstream)}
            {" · "}usage {sec(last.server.stt.usage ?? null)}</p>}
          {last.server.ai && <p>Coach checks/context {sec(last.server.ai.prepare)}
            {" · "}provider to headers {sec(last.server.ai.upstream)}</p>}
          {last.server.tts && <p>Voice checks {sec(last.server.tts.prepare)}
            {" · "}gateway to first audio {sec(last.server.tts.upstream)}</p>}
        </div>
      )}
      <p className="mt-2 text-[10px] text-muted-foreground">
        Timings only, kept in this page. No audio or words are recorded. Voice clip = the first
        reply sentence fully received.
      </p>
    </section>
  );
}
