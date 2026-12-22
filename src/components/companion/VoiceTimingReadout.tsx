// On-device voice timing readout (issue #108). Hidden unless the owner opens it:
// `?voiceDebug=1` in the address, or a long press (about one second) on the
// voice status line under the avatar. Shows, per stage, the last turn and the
// p50 / p95 of this page session, plus a one-line "time to first sound".
//
// Numbers only (see lib/companion/voice-timing.ts): no audio, no transcript, no
// reply text. Nothing here is sent anywhere.

import { useSyncExternalStore } from "react";
import {
  latencySummary,
  readoutRows,
  summaryLine,
  turnTable,
  voiceTiming,
  type EndReason,
  type TurnKind,
} from "@/lib/companion/voice-timing";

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
      {table.length > 0 && (
        <table className="mt-2 w-full text-left tabular-nums" data-testid="voice-timing-turns">
          <caption className="sr-only">
            Seconds per stage for each of the last 10 turns: silence wait, speech to text, AI first
            word, first voice clip, and time to first sound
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
                Voice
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
                </th>
                <td className="px-1 text-right">{sec(r.endpoint)}</td>
                <td className="px-1 text-right">{sec(r.stt)}</td>
                <td className="px-1 text-right">{sec(r.aiFirstToken)}</td>
                <td className="px-1 text-right">{sec(r.tts)}</td>
                <td className="px-1 text-right font-semibold">{sec(r.firstSound)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <p className="mt-1 text-[10px] text-muted-foreground">
        Wait = silence wait before sending; STT = upload and speech to text; AI = until the first
        word; Voice = first sentence clip received; Sound = end of your speech to the first reply
        sound.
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
          Seconds per stage: last turn, median and 95th percentile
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
        </div>
      )}
      <p className="mt-2 text-[10px] text-muted-foreground">
        Timings only, kept in this page. No audio or words are recorded. Voice clip = the first
        reply sentence fully received.
      </p>
    </section>
  );
}
