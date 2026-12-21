// On-device voice timing readout (issue #108). Hidden unless the owner opens it:
// `?voiceDebug=1` in the address, or a long press (about one second) on the
// voice status line under the avatar. Shows, per stage, the last turn and the
// p50 / p95 of this page session, plus a one-line "time to first sound".
//
// Numbers only (see lib/companion/voice-timing.ts): no audio, no transcript, no
// reply text. Nothing here is sent anywhere.

import { useSyncExternalStore } from "react";
import {
  readoutRows,
  summaryLine,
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

  return (
    <section
      aria-label="Voice timing (debug)"
      className="mt-3 rounded-md border border-border/60 bg-card/60 p-3 text-xs text-foreground"
    >
      <div className="flex items-start justify-between gap-2">
        <h2 className="font-sans text-xs font-semibold">Voice timing (this device only)</h2>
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
