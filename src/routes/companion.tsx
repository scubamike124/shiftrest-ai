import { createFileRoute, Link, useNavigate, useSearch } from "@tanstack/react-router";
import { requireSession } from "@/lib/require-session";

import { lazy, Suspense, useEffect, useMemo, useRef, useState } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import {
  Mic,
  Send,
  Settings2,
  Sparkles,
  Shield,
  Loader2,
  Square,
  Volume2,
  VolumeX,
  Volume1,
  AlertCircle,
  X,
} from "lucide-react";
import { toast } from "sonner";
import { supabase } from "@/integrations/supabase/client";
import { fetchPrefs, savePrefs, type Prefs } from "@/lib/prefs";
import { type OrbState } from "@/components/PilotOrb";
import { PilotPortrait, type PortraitState } from "@/components/companion/PilotPortrait";
import { avatarStateLabel } from "@/components/companion/Avatar";
import { MIC_START_FAILED_MESSAGE, useMicRecorder, type MicStopMeta } from "@/lib/voice/useMicRecorder";
import { useCompanionMic } from "@/lib/voice/useCompanionMic";
import { micDiag } from "@/lib/voice/mic-diagnostics";
import {
  HandsFreeLoop,
  classifyCapture,
  evaluateGate,
  onSpeechStartedWhileOpen,
  openCapture,
  stopAndDiscard,
  stopMessage,
  type HandsFreeStopReason,
} from "@/lib/companion/hands-free-loop";
import { isQuietModeOn } from "@/lib/quiet-mode";
import { useOpenAIRealtime } from "@/lib/realtime/useOpenAIRealtime";
import { isYes, isNo } from "@/lib/voice/companion-sound-bridge";
import { parseIntent, type Intent } from "@/lib/voice/intent-router";
import { TRACKS } from "@/lib/sounds/catalog";
import { fetchCompanionHints, listPendingProposals } from "@/lib/memory-proposals";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { Label } from "@/components/ui/label";
import {
  Sheet,
  SheetContent,
  SheetHeader,
  SheetTitle,
  SheetDescription,
  SheetTrigger,
} from "@/components/ui/sheet";
import { cn } from "@/lib/utils";
import { DailyBrief } from "@/components/companion/DailyBrief";
import { ActionCard } from "@/components/companion/ActionCard";
import { ActionHistorySheet } from "@/components/companion/ActionHistorySheet";
import {
  describeAction,
  executeAction,
  intentToAction,
  isDestructive,
  type CompanionAction,
} from "@/lib/companion/actions";
import { recordHistory } from "@/lib/companion/action-history";
import { narrate } from "@/lib/companion/narration";
import { BreathingOverlay } from "@/components/sleep/BreathingOverlay";
import {
  loadLocalPrefs,
  saveLocalPrefs,
  type CompanionLocalPrefs,
} from "@/lib/companion/voice-action-prefs";
import { inQuietHours } from "@/lib/companion/quiet-hours";
import { getDayPart, greetingLabel } from "@/lib/time/day-part";
import {
  speak,
  stopSpeaking,
  beginSpeakTurn,
  speakQueued,
  isReplyPlaying,
  prepareVoicePlayback,
  isVoicePlaybackUnlocked,
  resumeReplyOutput,
} from "@/lib/companion/speak";
import {
  allowanceNextFree,
  isAllowanceCoolingDown,
  noteAllowanceRejected,
  resetTtsProviderHealth,
  ttsBadgeLabel,
  ttsReasonMessage,
} from "@/lib/companion/tts-fetch";
import { CUT_REPLY_LINE, EMPTY_REPLY_MESSAGE, isEmptyReply } from "@/lib/companion/reply-guard";
import { bulletsToProse } from "@/lib/companion/speech-normalize";
import {
  consentTapOutcome,
  preloadConsent,
} from "@/lib/companion/consent-gate";
import { StreamingChunker, type SpeechChunk } from "@/lib/companion/speech-chunker";
import { track } from "@/lib/companion/analytics";
import { CompanionIntroSheet } from "@/components/companion/CompanionIntroSheet";

import { ThinkingShimmer } from "@/components/companion/ThinkingShimmer";
import { MarkdownMessage } from "@/components/companion/MarkdownMessage";
import { NowPlayingStrip } from "@/components/companion/NowPlayingStrip";
import { WindDownQuickAction } from "@/components/companion/WindDownQuickAction";
import {
  CompanionQuickGrid,
  type CompanionQuickActionId,
} from "@/components/companion/CompanionQuickGrid";

import { DebugHUD } from "@/components/companion/DebugHUD";
import { AllowanceNotice } from "@/components/ai/AllowanceMeter";
import { COMPANION_DOCK } from "@/components/companion/dock";
import { voicePreflight } from "@/lib/ai/allowance";
import { createLateCue } from "@/lib/voice/late-cue";
import { isAccidentalStop } from "@/lib/voice/endpointing";
import {
  AI_IDLE_TIMEOUT_MS,
  sttTimeoutFor,
  startDeadline,
  type Deadline,
} from "@/lib/voice/request-deadline";
import { peekAllowanceSnapshot } from "@/hooks/use-ai-allowance";
import { markVoice, voiceTiming, captureServerTiming } from "@/lib/companion/voice-timing";
import { pickGreetingVoice } from "@/lib/companion/greeting-voice";
import { useVoiceDebug } from "@/components/companion/useVoiceDebug";
import { VoiceTimingReadout } from "@/components/companion/VoiceTimingReadout";
import { emitDebug, emitHttpStatus } from "@/lib/companion/debug-bus";
import { useSession } from "@/hooks/use-session";
import { isNativeApp, useIsNativeApp } from "@/lib/native-app";
import { alarmNotice } from "@/lib/alarm/availability";
import { dailyLimitBody, describeAIRefusal } from "@/lib/ai/refusal";
import {
  aiFetch,
  ensureAIConsent,
  getAIConsentState,
  isAIConsentRefusal,
  loadAIConsent,
} from "@/lib/ai/consent-client";
import { readAIRefusal, toastAIRefusal } from "@/lib/ai/refusal-client";
import {
  CRISIS_LOCAL_REPLY,
  hasCrisisCue,
  shouldSendToAI,
  showCardOnCrisis,
  withoutCrisisTurns,
} from "@/lib/safety/crisis-cues";
import { CrisisSupportCard } from "@/components/safety/CrisisSupportCard";
import { hasLiveVoice } from "@/lib/live/live-access.functions";

const LiveCompanion = lazy(() =>
  import("@/components/companion/LiveCompanion").then((m) => ({ default: m.LiveCompanion })),
);

/**
 * Toasts that tell the user to tap the mic. The default toast position (bottom, above the
 * bottom nav) sits exactly on the composer row, so for ~4 s it covered the mic it was asking
 * the user to tap. These go to the top of the screen instead.
 */
const MIC_TOAST = { position: "top-center" } as const;

/** Force-show the morning brief on the companion screen when ?brief=1. */
function forcedMorning(): boolean {
  if (typeof window === "undefined") return false;
  return new URLSearchParams(window.location.search).get("brief") === "1";
}

/** Map the internal orb state (+ live listening) to the portrait's 3-state model. */
function orbToPortrait(state: OrbState, listening: boolean): PortraitState {
  if (state === "speaking") return "speaking";
  if (state === "thinking") return "thinking";
  if (listening || state === "listening") return "speaking"; // glow/pulse while listening
  return "idle";
}

export const Route = createFileRoute("/companion")({
  ssr: false,
  beforeLoad: requireSession,
  validateSearch: (
    s: Record<string, unknown>,
  ): {
    prompt?: string;
    period?: "morning" | "afternoon" | "evening";
    intro?: 1;
    greet?: 1;
  } => ({
    prompt: typeof s.prompt === "string" ? s.prompt.slice(0, 500) : undefined,
    period:
      s.period === "morning" || s.period === "afternoon" || s.period === "evening"
        ? s.period
        : undefined,
    intro: s.intro === 1 || s.intro === "1" ? (1 as const) : undefined,
    greet: s.greet === 1 || s.greet === "1" ? (1 as const) : undefined,
  }),

  head: () => ({
    meta: [
      { title: "Companion — Your personal AI | RestPilot AI" },
      {
        name: "description",
        content:
          "Meet your RestPilot Companion: a private, on-call AI you can name, talk to, and trust. Foundation release.",
      },
    ],
  }),
  component: Companion,
});

type Msg = {
  role: "user" | "assistant";
  content: string;
  action?: CompanionAction;
  actionDone?: { ok: boolean; message: string } | null;
};

function firstName(p: Prefs): string {
  return p.preferredName?.trim() || "there";
}

/**
 * Time-aware bedside greeting. Returns a short, calm headline + sub-line.
 * Buckets come from the shared @/lib/time/day-part helper so Home,
 * Companion, and the voice brief never disagree about "morning" vs
 * "evening".
 */
function timeGreeting(name: string): { hi: string; sub: string } {
  const now = new Date();
  const part = getDayPart(now);
  const hi = `${greetingLabel(now)}, ${name}.`;
  const sub =
    part === "morning"
      ? "Want help easing into the day?"
      : part === "afternoon"
        ? "Need a reset before the next part of your day?"
        : part === "evening"
          ? "Want me to help you wind down?"
          : "Want something quiet to help you sleep?";
  return { hi, sub };
}

/** What the live page leaves to the usual one: the talk so far, why, the message box, what nobody answered. */
type Handover = { messages: Msg[]; line: string | null; draft: string; send: string | null };
const LIVE_BEFORE = "restpilot.liveVoice";

/**
 * The live page, where the server says that this account can talk now; else CompanionPage. The answer is
 * remembered on the device, so that the page is not exchanged a second after it has opened. If it is not
 * known yet and somebody has already touched the page, this visit goes on with what is there.
 */
function Companion() {
  const user = useSession().session?.user?.id;
  const [live, setLive] = useState(false);
  // Set once no live talk is possible any more: the usual voice goes on with the same conversation, and
  // `line` says why. The next visit asks the server again.
  const [usual, setUsual] = useState<Handover | null>(null);
  useEffect(() => {
    if (!user) return;
    let touched = false;
    const touch = () => (touched = true);
    window.addEventListener("pointerdown", touch, { once: true });
    const before = localStorage.getItem(LIVE_BEFORE) === user;
    setLive(before);
    void hasLiveVoice()
      .then((on) => {
        if (on) localStorage.setItem(LIVE_BEFORE, user);
        else localStorage.removeItem(LIVE_BEFORE);
        if (!touched) setLive(on);
      })
      .catch(() => {
        localStorage.removeItem(LIVE_BEFORE); // not known: the page everybody has
        if (!touched) setLive(false);
      });
    return () => window.removeEventListener("pointerdown", touch);
  }, [user]);
  if (usual || !live) return <CompanionPage key={usual ? "on" : "new"} from={usual} />;
  return (
    <Suspense fallback={null}>
      <LiveCompanion
        onUsualVoice={(from) =>
          setUsual({
            ...from,
            messages: from.messages.map(({ role, content }) => ({ role, content })),
          })
        }
      />
    </Suspense>
  );
}

function CompanionPage({ from }: { from: Handover | null }) {
  const qc = useQueryClient();
  const { session, ready: sessionReady, hasSession, hasAccessToken } = useSession();
  // sessionEmail removed: Preferred Name is the sole source for personalization.
  const signedIn: boolean | null = sessionReady ? hasSession && hasAccessToken : null;

  const prefsQ = useQuery({
    queryKey: ["prefs"],
    queryFn: fetchPrefs,
    enabled: sessionReady && hasSession && hasAccessToken,
  });
  const prefs = prefsQ.data;

  // Load the AI-permission answer as soon as there is a session. The mic's tap-to-talk path only
  // starts recording when that answer is already "granted" (iOS needs getUserMedia inside the tap),
  // and nothing else asks for it before the first spoken turn, so on a fresh page the first tap
  // used to load it, open nothing and say nothing.
  // A failed load is retried once, and again on every tap.
  useEffect(() => {
    if (!signedIn) return;
    let cancelled = false;
    void preloadConsent(
      () => loadAIConsent(),
      (ms) => new Promise<void>((r) => setTimeout(r, ms)),
      () => cancelled,
    ).catch(() => {
      /* status stays "unknown": the tap says so */
    });
    return () => {
      cancelled = true;
    };
  }, [signedIn]);

  // Hidden unless the address has ?voiceDebug=1: per-turn voice timings (numbers only).
  const voiceDebug = useVoiceDebug();

  const companionOn = prefs?.assistantMode === "companion";
  const aiName = prefs?.assistantName?.trim() || "RestPilot";
  const memoryOn = Boolean(prefs?.memoryEnabled);

  // Hydration-safe flag: time-aware greeting renders only after mount.
  const [mountedGreeting, setMountedGreeting] = useState(false);
  useEffect(() => {
    setMountedGreeting(true);
  }, []);

  const savePref = useMutation({
    mutationFn: (p: Partial<Prefs>) => savePrefs(p),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["prefs"] }),
    onError: (e: unknown) => toast.error(e instanceof Error ? e.message : "Couldn't save"),
  });

  // Chat state — session-local, foundation only.
  const [messages, setMessages] = useState<Msg[]>(from?.messages ?? []);
  /** Why the live voice has made way for this one; until the next tap. */
  const [handover, setHandover] = useState(from?.line ?? null);
  const [input, setInput] = useState(from?.draft ?? "");
  const [sending, setSending] = useState(false);
  const [crisisCard, setCrisisCard] = useState(false);
  const [orbState, setOrbState] = useState<OrbState>("idle");
  const abortRef = useRef<AbortController | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  /** The message box stays in view, so a typed question brings its growing answer into view as well. */
  const followRef = useRef(false);

  // Mic for voice input → fills the composer.
  // silenceMs (2200) is the UPPER BOUND of the quiet window: natural mid-sentence
  // pauses on iPhone Safari often exceed 1s, which once cut users off. The window
  // itself adapts (about 1.5 s after a normal utterance, 1.8 s after a very short
  // one, longer for a speaker who pauses; see lib/voice/endpointing.ts), so a
  // reply no longer waits a flat 2.2 s after the last word (issue #108).
  // noSpeechMs raised to 10s so cold-start "thinking before speaking" isn't dropped as empty.
  const {
    state: micState,
    level,
    reserved: micReserved,
    start: micStart,
    stop: micStop,
    cancel: micCancel,
    getState: micGetState,
    getFailure: micGetFailure,
    error: micError,
    release: micRelease,
  } = useCompanionMic(
    useMicRecorder({ silenceMs: 2200, maxMs: 15_000, noSpeechMs: 10_000, timing: true }),
    () => getAIConsentState().status === "granted" && document.visibilityState === "visible",
  );
  const [transcribing, setTranscribing] = useState(false);

  // Voice engine — OpenAI Realtime over WebRTC. Replaces the legacy
  // STT → /api/ai → TTS loop for spoken turns. Text (typed) messages still
  // flow through handleSend + /api/ai + speak() so action cards, intent
  // routing, quiet hours, and ElevenLabs voice prefs remain intact.
  const rt = useOpenAIRealtime();
  const realtimeActive =
    rt.status === "connecting" ||
    rt.status === "listening" ||
    rt.status === "thinking" ||
    rt.status === "speaking";
  // Push realtime transcript entries into the conversation as they arrive.
  const rtSeenTranscriptRef = useRef(new Set<string>());
  useEffect(() => {
    if (rt.transcript.length === 0) return;
    const seen = rtSeenTranscriptRef.current;
    const fresh = rt.transcript.filter((t) => !seen.has(t.id));
    if (fresh.length === 0) return;
    fresh.forEach((t) => seen.add(t.id));
    // Same local crisis-cue check on what the user said in a live voice call.
    if (fresh.some((t) => t.from === "user" && hasCrisisCue(t.text))) setCrisisCard(true);
    setMessages((cur) => [...cur, ...fresh.map((t) => ({ role: t.from, content: t.text }) as Msg)]);
  }, [rt.transcript]);
  // Surface realtime errors as a toast (once per error).
  const rtErrorRef = useRef<string | null>(null);
  useEffect(() => {
    if (rt.error && rt.error !== rtErrorRef.current) {
      rtErrorRef.current = rt.error;
      if (rt.voiceUnavailable) toast(rt.error, MIC_TOAST);
      else toast.error(rt.error, MIC_TOAST);
    }
    if (!rt.error) rtErrorRef.current = null;
  }, [rt.error, rt.voiceUnavailable]);

  // Slice 4 — sound command bridge. Pending confirmation for low-confidence guesses.
  const navigate = useNavigate();
  const search = useSearch({ from: Route.id });
  const [pendingSoundIntent, setPendingSoundIntent] = useState<Intent | null>(null);
  // Slice 5 — once-per-session memory offer (don't overuse memory in chat).
  const [memoryOfferUsed, setMemoryOfferUsed] = useState(false);
  // Slice 8 — voice + action local prefs.
  const [localPrefs, setLocalPrefs] = useState<CompanionLocalPrefs>(() => loadLocalPrefs());
  useEffect(() => {
    const onChange = () => setLocalPrefs(loadLocalPrefs());
    if (typeof window !== "undefined") {
      window.addEventListener("companion-local-prefs:changed", onChange);
      return () => window.removeEventListener("companion-local-prefs:changed", onChange);
    }
  }, []);
  const updateLocal = (patch: Partial<CompanionLocalPrefs>) => setLocalPrefs(saveLocalPrefs(patch));

  // Pass 3 + Pass 6 — drive emotion state from user/AI signals.
  // We keep a ref to the latest messages so the event handler reads fresh data
  // without re-subscribing on every keystroke.
  const messagesSnapshotRef = useRef<Msg[]>([]);
  useEffect(() => {
    messagesSnapshotRef.current = messages;
  }, [messages]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const onTurnEnd = async () => {
      const last = messagesSnapshotRef.current.filter((m) => m.role === "assistant").slice(-1)[0];
      const { inferFromText, setEmotion } = await import("@/lib/companion/emotion");
      if (localPrefs.companionMode === "sleep") {
        setEmotion("sleep");
        return;
      }
      setEmotion(inferFromText(last?.content ?? ""));
    };
    const onStatus = async (e: Event) => {
      const d = (e as CustomEvent<{ status: string }>).detail;
      if (d?.status !== "started") return;
      const { setEmotion } = await import("@/lib/companion/emotion");
      if (localPrefs.companionMode === "sleep") setEmotion("sleep");
      else setEmotion("listening");
    };
    window.addEventListener("companion:turn-ended", onTurnEnd as EventListener);
    window.addEventListener("companion:voice-status", onStatus as EventListener);
    return () => {
      window.removeEventListener("companion:turn-ended", onTurnEnd as EventListener);
      window.removeEventListener("companion:voice-status", onStatus as EventListener);
    };
  }, [localPrefs.companionMode]);

  // Reflect sleep mode immediately even outside of a turn.
  useEffect(() => {
    if (typeof window === "undefined") return;
    void import("@/lib/companion/emotion").then(({ setEmotion }) => {
      if (localPrefs.companionMode === "sleep") setEmotion("sleep");
      else setEmotion("neutral");
    });
  }, [localPrefs.companionMode]);
  // Slice 8 — breathing overlay + action busy state.
  const [breathingOpen, setBreathingOpen] = useState(false);
  const [actionBusy, setActionBusy] = useState<number | null>(null);
  // Phase D — voice playback status from speak.ts events.
  const [voiceStatus, setVoiceStatus] = useState<"idle" | "speaking" | "failed">("idle");
  // Voice-off / quiet-hours / autoplay-blocked banner (never silently skip).
  const [voiceSkipped, setVoiceSkipped] = useState<
    null | "disabled" | "quiet_hours" | "autoplay_blocked" | "playback_error" | `tts_${string}`
  >(null);
  // Why the last voice attempt failed (distinct per cause — see tts-fetch.ts).
  const [voiceFailReason, setVoiceFailReason] = useState<string | null>(null);
  useEffect(() => {
    if (typeof window === "undefined") return;
    let failTimer: ReturnType<typeof setTimeout> | null = null;
    let unlocked = false;
    let firstGestureAt = 0;
    const recentFails: number[] = [];
    const onFirstGesture = () => {
      firstGestureAt = Date.now();
    };
    const onStatus = (e: Event) => {
      const detail = (e as CustomEvent<{ status: string; reason?: string }>).detail;
      if (detail.status === "started") {
        if (failTimer) {
          clearTimeout(failTimer);
          failTimer = null;
        }
        setVoiceStatus("speaking");
        setVoiceSkipped(null);
        recentFails.length = 0;
      } else if (detail.status === "failed") {
        // Only show the persistent "Voice unavailable" banner AFTER audio
        // has been unlocked by a user gesture AND we are past the 750ms
        // grace window that covers the iOS Safari resume race. Pre-unlock
        // and immediately-post-gesture rejections are a browser-policy
        // artifact, not a real failure.
        const now = Date.now();
        const inGrace = firstGestureAt > 0 && now - firstGestureAt < 750;
        recentFails.push(now);
        while (recentFails.length && now - recentFails[0] > 5000) recentFails.shift();
        const persistent = recentFails.length >= 2;
        setVoiceStatus("failed");
        setVoiceFailReason(detail.reason ?? null);
        if (detail.reason?.startsWith("tts_")) {
          // Provider/config/network failure (every provider AND the device voice failed):
          // not a browser-policy race, so say so immediately and specifically.
          setVoiceSkipped(detail.reason as `tts_${string}`);
        } else if (
          unlocked &&
          !inGrace &&
          persistent &&
          (detail.reason === "autoplay_blocked" || detail.reason === "playback_error")
        ) {
          setVoiceSkipped(detail.reason);
        }
        if (failTimer) clearTimeout(failTimer);
        failTimer = setTimeout(() => setVoiceStatus("idle"), 6000);
      } else if (detail.status === "skipped") {
        if (detail.reason === "disabled" || detail.reason === "quiet_hours") {
          setVoiceSkipped(detail.reason);
        }
        setVoiceStatus((s) => (s === "failed" ? s : "idle"));
      } else if (detail.status === "ended") {
        setVoiceStatus((s) => (s === "failed" ? s : "idle"));
      }
    };
    const onUnlock = () => {
      unlocked = true;
      setVoiceSkipped((cur) =>
        cur === "autoplay_blocked" || cur === "playback_error" ? null : cur,
      );
    };
    window.addEventListener("companion:first-gesture", onFirstGesture);
    window.addEventListener("companion:voice-status", onStatus);
    window.addEventListener("companion:voice-unlocked", onUnlock);
    return () => {
      window.removeEventListener("companion:first-gesture", onFirstGesture);
      window.removeEventListener("companion:voice-status", onStatus);
      window.removeEventListener("companion:voice-unlocked", onUnlock);
      if (failTimer) clearTimeout(failTimer);
    };
  }, []);

  // Phase D — hold-to-talk: cancel-before-send flag for the mic recorder.
  const cancelMicRef = useRef(false);
  // Auto-reopen mic after Aura finishes speaking if the last turn was a voice turn.
  const lastTurnViaVoiceRef = useRef(false);
  const autoReopenMicRef = useRef(false);
  // Slice 10 — TTS playback is now serialized in @/lib/companion/speak.ts.

  const execCtx = {
    signedIn: signedIn === true,
    navigate: (to: string, search?: Record<string, string>) => {
      navigate({ to, search: search ?? undefined } as never).catch(() => undefined);
    },
    openBreathing: () => setBreathingOpen(true),
  };

  // Prefill from ?prompt= once on mount.
  const promptedRef = useRef(false);
  useEffect(() => {
    if (promptedRef.current) return;
    if (search.prompt) {
      promptedRef.current = true;
      setInput(search.prompt);
    }
  }, [search.prompt]);

  // Slice 5 — companion memory awareness (only when memory is enabled).
  const hintsQ = useQuery({
    queryKey: ["companion-hints"],
    queryFn: fetchCompanionHints,
    enabled: signedIn === true && memoryOn,
    staleTime: 60_000,
  });
  const proposalsQ = useQuery({
    queryKey: ["memory-proposals", "pending"],
    queryFn: listPendingProposals,
    enabled: signedIn === true && memoryOn,
    staleTime: 30_000,
  });
  const pendingProposalCount = proposalsQ.data?.length ?? 0;

  useEffect(() => {
    // Priority: listening > speaking > thinking > idle. Speaking wins over
    // "thinking" so the avatar's alive presence is visible the moment audio
    // begins, even while the model is still streaming the rest of its reply.
    // Realtime states win when a WebRTC session is active.
    if (rt.status === "speaking") setOrbState("speaking");
    else if (rt.status === "thinking" || rt.status === "connecting") setOrbState("thinking");
    else if (rt.status === "listening") setOrbState("listening");
    else if (micState === "listening") setOrbState("listening");
    else if (voiceStatus === "speaking") setOrbState("speaking");
    else if (transcribing || sending) setOrbState("thinking");
    else setOrbState("idle");
  }, [micState, transcribing, sending, voiceStatus, rt.status]);

  useEffect(() => {
    if (listRef.current) listRef.current.scrollTop = listRef.current.scrollHeight;
    if (followRef.current) listRef.current?.scrollIntoView({ block: "end" });
  }, [messages, sending]);

  // One-time greeting on entry. We render greeting text immediately but DO
  // NOT auto-speak before a user gesture — browsers block autoplay and a
  // failed greeting playback can leave voiceStatus stuck in "speaking",
  // causing the avatar to glow indefinitely. Voice begins on the first tap.
  const micTapRef = useRef(false);
  const greetedRef = useRef(false);
  useEffect(() => {
    if (greetedRef.current) return;
    if (signedIn !== true) return;
    // Wait for prefs (success or error) so we know the user's name.
    if (!prefsQ.isSuccess && !prefsQ.isError) return;
    if (messages.length > 0) return;
    greetedRef.current = true;
    const name = firstName(prefs ?? ({} as Prefs));
    const now = new Date();
    const part = getDayPart(now);
    const label = greetingLabel(now);
    // Soft lead-in ("… ") + comma break = ElevenLabs eases into the opener at
    // mid-prose loudness instead of a punchy, louder/faster cold start. Mirrors
    // the fix shipped for the Dashboard Voice Briefing.
    const tail =
      part === "morning"
        ? "I'm here — how can I help this morning?"
        : part === "afternoon"
          ? "I'm here — how can I help this afternoon?"
          : part === "evening"
            ? "I'm here — how can I help this evening?"
            : "I'm here — want something calming to help you sleep?";
    const opener = `… ${label}, ${name}. ${tail}`;
    setMessages([{ role: "assistant", content: opener }]);
    greetingTextRef.current = opener;
    emitDebug("greet-shown");
    track({ event: "companion_greeting_shown", trigger: search.greet ? "url" : "auto" });
  }, [signedIn, prefs, prefsQ.isSuccess, prefsQ.isError, messages.length, search.greet]);

  // First user gesture → unlock audio + speak the greeting aloud once.
  // iOS Safari requires playback to start strictly INSIDE a user gesture and
  // only after the AudioContext is genuinely resumed. The previous version
  // called speak() synchronously after prepareVoicePlayback() which raced
  // the unlock signal and produced spurious "autoplay_blocked" failures →
  // the false "Voice unavailable" banner. We now:
  //   1. prime playback,
  //   2. await the `companion:voice-unlocked` event (or a short fallback),
  //   3. then speak the greeting.
  // We also stamp `firstGestureAt` so the voice-status reducer can ignore
  // any failure events that arrive in the first 750ms after the tap.
  const greetingTextRef = useRef<string | null>(null);
  const greetSpokenRef = useRef(false);
  // The signed-in account, for the once-per-day neural greeting (stored per user id).
  const userIdRef = useRef<string | null>(null);
  userIdRef.current = session?.user?.id ?? null;
  useEffect(() => {
    if (typeof window === "undefined") return;
    if (signedIn !== true) return;
    const onFirstGesture = () => {
      if (greetSpokenRef.current) return;
      greetSpokenRef.current = true;
      window.dispatchEvent(new CustomEvent("companion:first-gesture"));
      prepareVoicePlayback();
      const text = greetingTextRef.current;
      if (!text) return;
      const fire = () => {
        // A delayed unlock must never start the greeting over a microphone turn.
        if (micTapRef.current || micApiRef.current.getState() !== "idle") return;
        // The neural voice (an /api/tts request that spends allowance) speaks the
        // greeting at most once per local day on this device; later visits that
        // day use the phone's own voice, which is free. The text is shown anyway.
        const greetingVoice = pickGreetingVoice(new Date(), undefined, userIdRef.current);
        void speak(text, {
          voice: prefs?.voiceId ?? null,
          source: "assistant_reply",
          deviceOnly: greetingVoice === "device",
        });
      };
      let done = false;
      const onUnlock = () => {
        if (done) return;
        done = true;
        window.removeEventListener("companion:voice-unlocked", onUnlock);
        fire();
      };
      window.addEventListener("companion:voice-unlocked", onUnlock);
      // Fallback: if unlock event never lands (some Safari versions don't
      // emit it until first playback), fire after 350ms anyway — by then
      // the AudioContext.resume() inside prepareVoicePlayback() has settled.
      window.setTimeout(() => {
        if (!done) {
          done = true;
          window.removeEventListener("companion:voice-unlocked", onUnlock);
          fire();
        }
      }, 350);
    };
    window.addEventListener("pointerdown", onFirstGesture, { once: true, passive: true });
    window.addEventListener("click", onFirstGesture, { once: true });
    return () => {
      window.removeEventListener("pointerdown", onFirstGesture);
      window.removeEventListener("click", onFirstGesture);
    };
  }, [signedIn, prefs?.voiceId]);

  // Audio unlock on EVERY kind of first touch, until it has worked. iOS does not treat every
  // event as an activating gesture (pointerdown may not count; touchend and click do), so the
  // unlock is tried on all three instead of only the first event, and stops once the shared
  // AudioContext is running and the silent clip played. The mic tap unlocks the same context.
  useEffect(() => {
    if (typeof window === "undefined" || signedIn !== true) return;
    const events = ["pointerdown", "touchend", "click"] as const;
    const off = () => events.forEach((t) => window.removeEventListener(t, onGesture));
    function onGesture() {
      if (isVoicePlaybackUnlocked()) return off();
      prepareVoicePlayback();
    }
    events.forEach((t) => window.addEventListener(t, onGesture, { passive: true }));
    return off;
  }, [signedIn]);

  // The voice debug panel's microphone numbers are collected only while the panel is on
  // (?voiceDebug=1 or ?debug=1); nothing is kept otherwise.
  useEffect(() => {
    const debugQuery =
      typeof window !== "undefined" && new URLSearchParams(window.location.search).has("debug");
    micDiag.setEnabled(voiceDebug.enabled || debugQuery);
    return () => micDiag.setEnabled(false);
  }, [voiceDebug.enabled]);

  // Safety: reset voiceStatus on mount so a stale "speaking" from a previous
  // session can't leave the avatar wedged in the glowing speaking state.
  useEffect(() => {
    setVoiceStatus("idle");
  }, []);

  // Watchdog: if we believe we're speaking but no audio-level events arrive
  // for 2.5s, force back to idle. Eliminates any "stuck speaking" path.
  useEffect(() => {
    if (typeof window === "undefined") return;
    let lastLevelAt = performance.now();
    const onLvl = () => {
      lastLevelAt = performance.now();
    };
    window.addEventListener("companion:audio-level", onLvl as EventListener);
    const interval = window.setInterval(() => {
      if (voiceStatus !== "speaking") return;
      // Direct media and device speech do not produce Web Audio levels.
      if (!speechOutstandingRef.current && !isReplyPlaying() && performance.now() - lastLevelAt > 2500) {
        setVoiceStatus("idle");
      }
    }, 500);
    return () => {
      window.removeEventListener("companion:audio-level", onLvl as EventListener);
      window.clearInterval(interval);
    };
  }, [voiceStatus]);

  // Mic-permission banner state — surfaces a clear message instead of a
  // silent dead-tap when the user has blocked the microphone.
  const [micBannerDismissed, setMicBannerDismissed] = useState(false);
  useEffect(() => {
    if (micState === "denied") {
      track({ event: "mic_permission_denied" });
    } else if (micState === "error") {
      track({ event: "mic_error" });
      toast.error(micError ?? MIC_START_FAILED_MESSAGE, MIC_TOAST);
    }
  }, [micState]);

  // Voice turn — OpenAI Realtime over WebRTC. First tap connects and starts
  // an always-on session (server-side VAD handles turn detection + barge-in).
  // Subsequent taps end the session. All state transitions
  // (listening / thinking / speaking) flow from rt.status into orbState.
  // Tap-to-talk fallback, used when live voice is switched off on the server:
  // record one utterance with the existing recorder, transcribe it with the
  // existing /api/stt, then send it through the normal text path so the reply
  // is spoken by the existing speak() pipeline (same as typed turns).
  const handleSendRef = useRef(handleSend);
  const sendingRef = useRef(false);
  const pttGenRef = useRef(0); // bumped on reset/unmount: stale transcripts are dropped
  useEffect(() => {
    handleSendRef.current = handleSend;
    sendingRef.current = sending;
  });
  useEffect(() => {
    const cue = tapCueRef.current;
    return () => {
      pttGenRef.current += 1;
      cue?.cancel();
    };
  }, []);
  // ── Hands-free conversation ───────────────────────────────────────
  // After a spoken reply has finished, the mic reopens by itself to listen for
  // the next utterance. The rules live in lib/companion/hands-free-loop.ts (pure,
  // unit-tested); this block only connects them to the recorder, the speech
  // pipeline and the page state. The first start is always a user tap (iOS needs
  // a gesture); restarts are programmatic and reuse the recorder's live stream.
  const transcribingRef = useRef(false);
  const crisisRef = useRef(false);
  const voiceStatusRef = useRef<"idle" | "speaking" | "failed">("idle");
  // True from the moment a reply chunk is handed to the speech pipeline until the
  // pipeline reports the turn ended / skipped. Covers the gap while audio is
  // still being fetched, when voiceStatus is not "speaking" yet.
  const speechOutstandingRef = useRef(false);
  const replyFailedRef = useRef(false);
  // Why the reply failed, when it matters to the loop: "allowance" = the user's own AI
  // allowance was refused (hands-free ends quietly instead of "something went wrong").
  const replyFailReasonRef = useRef<HandsFreeStopReason>("error");
  // pttGenRef as it was when the current capture STARTED: a reset in between drops the audio.
  const captureGenRef = useRef(0);
  const speakSeqRef = useRef(0);
  // A spoken "one moment" for a TAP turn whose reply is late (speech to text + AI + the first
  // voice clip take longer than about 2.5 s). Device voice only (no /api/tts request, no
  // allowance), armed when the recording is sent, dropped the moment the first real reply
  // sentence is queued, the reply is already audible, or the turn ends without a reply. Never
  // armed for hands-free turns: their speech events race the loop (see transcribeAndSend).
  const cueSpokenRef = useRef(false);
  const tapCueRef = useRef<ReturnType<typeof createLateCue> | null>(null);
  if (tapCueRef.current === null) {
    tapCueRef.current = createLateCue({
      speak: (text) => {
        cueSpokenRef.current = true;
        voiceTiming.annotate({ lateCue: true }); // a count for the voice timing panel, nothing else
        speakQueued(text, { source: "assistant_reply", deviceOnly: true });
      },
      setTimeout: (fn, ms) => window.setTimeout(fn, ms),
      clearTimeout: (h) => window.clearTimeout(h as number),
      isReplyAudible: () => isReplyPlaying(),
    });
  }
  const micApiRef = useRef({
    start: micStart,
    cancel: micCancel,
    getState: micGetState,
    getFailure: micGetFailure,
    release: micRelease,
  });
  const handleCaptureRef = useRef<(blob: Blob | null, meta: MicStopMeta) => void>(() => {});
  const [handsFreeActive, setHandsFreeActive] = useState(false);
  // The phone paused page audio between turns (call, Siri, another app): a programmatic reopen
  // cannot resume it, so hands-free waits for ONE tap ("Tap to continue hands-free").
  const [handsFreeNeedsTap, setHandsFreeNeedsTap] = useState(false);
  const loopRef = useRef<HandsFreeLoop | null>(null);
  if (loopRef.current === null) {
    loopRef.current = new HandsFreeLoop({
      timers: {
        set: (fn, ms) => setTimeout(fn, ms),
        clear: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
      },
      now: () => Date.now(),
      gate: () =>
        evaluateGate({
          visible: typeof document === "undefined" || document.visibilityState === "visible",
          consentGranted: getAIConsentState().status === "granted",
          crisisCard: crisisRef.current,
          allowanceExhausted:
            isAllowanceCoolingDown() || voicePreflight(peekAllowanceSnapshot()).blocked,
          repliesAudible: repliesAudibleNow(),
          speaking: voiceStatusRef.current === "speaking" || speechOutstandingRef.current,
          sending: sendingRef.current,
          transcribing: transcribingRef.current,
          micBusy: ["requesting", "listening", "encoding"].includes(micApiRef.current.getState()),
        }),
      // If the loop stops while the recorder is still opening, openCapture closes it again.
      listen: () => {
        captureGenRef.current = pttGenRef.current;
        return openCapture(loopRef.current!, micApiRef.current, (blob, meta) =>
          handleCaptureRef.current(blob, meta),
        );
      },
      onNeedsTap: () => {
        setHandsFreeNeedsTap(true);
        toast("Tap the mic to continue hands-free.", MIC_TOAST);
      },
      onStop: (reason) => {
        setHandsFreeActive(false);
        setHandsFreeNeedsTap(false);
        // A tap on the mic finishes (and sends) the open capture; every other
        // stop throws it away.
        if (reason !== "user") micApiRef.current.cancel();
        // Nothing will be recorded for a long while (the allowance frees up gradually):
        // close the microphone stream itself, not just the audio graph, so the OS
        // recording indicator and the call-style audio route are released.
        if (reason === "allowance") micApiRef.current.release();
        // Any other end of a hands-free session (hidden, muted, crisis, no speech, error...) also
        // closes the stream: a track that is only disabled is not proof the OS recording indicator
        // is off. The next tap opens it again. (A user tap is released in handlePushToTalk, after
        // the open capture has been finalized.)
        else if (reason !== "user") micApiRef.current.release();
        const msg = stopMessage(reason);
        if (msg) toast(msg, MIC_TOAST);
      },
    });
  }
  function repliesAudibleNow(): boolean {
    const p = loadLocalPrefs();
    return p.voiceRepliesEnabled && !inQuietHours(p.quietHours) && !isQuietModeOn();
  }
  useEffect(() => {
    transcribingRef.current = transcribing;
    crisisRef.current = crisisCard;
    voiceStatusRef.current = voiceStatus;
    micApiRef.current = {
      start: micStart,
      cancel: micCancel,
      getState: micGetState,
      getFailure: micGetFailure,
      release: micRelease,
    };
    handleCaptureRef.current = onCapture;
  });
  useEffect(() => {
    const loop = loopRef.current;
    if (!loop || typeof window === "undefined") return;
    const finished = () => {
      speechOutstandingRef.current = false;
      loop.speechFinished();
    };
    const onStatus = (e: Event) => {
      const d = (e as CustomEvent<{ status: string; reason?: string }>).detail;
      if (d?.status === "started") {
        // Other speech (greeting, narration, replay) must never be recorded as the user.
        const inSession = loop.active;
        if (onSpeechStartedWhileOpen(loop, micApiRef.current) && !inSession) {
          toast("Paused while I was speaking. Tap to talk again.", MIC_TOAST);
        }
      } else if (d?.status === "failed") {
        // Reply audio could not be played: do not keep a hot mic open around silence.
        if (loop.active) loop.stop("error");
      } else if (d?.status === "skipped") {
        const muted = d.reason === "disabled" || d.reason === "quiet_hours";
        if (muted && loop.active) loop.stop("muted");
        else finished();
      } else if (d?.status === "ended") {
        finished();
      }
    };
    const onHidden = () => {
      // Also closes a plain tap-to-talk capture: nothing is recorded or uploaded in the background.
      if (document.visibilityState === "hidden") stopAndDiscard(loop, micApiRef.current, "hidden");
    };
    const onPageHide = () => stopAndDiscard(loop, micApiRef.current, "hidden");
    window.addEventListener("companion:turn-ended", finished);
    window.addEventListener("companion:voice-status", onStatus);
    document.addEventListener("visibilitychange", onHidden);
    window.addEventListener("pagehide", onPageHide);
    return () => {
      window.removeEventListener("companion:turn-ended", finished);
      window.removeEventListener("companion:voice-status", onStatus);
      document.removeEventListener("visibilitychange", onHidden);
      window.removeEventListener("pagehide", onPageHide);
      loop.stop("unmount");
    };
  }, []);
  // The crisis card always ends hands-free listening, immediately.
  useEffect(() => {
    if (crisisCard) loopRef.current?.stop("crisis");
    // The message box stays in view, so nobody scrolls down to find the card.
    if (crisisCard) document.getElementById("crisis-card")?.scrollIntoView({ block: "center" });
  }, [crisisCard]);
  // Turning the toggle off ends a running session.
  useEffect(() => {
    if (!localPrefs.handsFreeEnabled && loopRef.current?.active) {
      stopAndDiscard(loopRef.current, micApiRef.current);
    }
  }, [localPrefs.handsFreeEnabled]);

  /** A capture ended (silence cut-off, max length, or the user tapped stop). */
  function onCapture(blob: Blob | null, meta: MicStopMeta) {
    const loop = loopRef.current;
    loop?.captureClosed(); // the mic is closed: the listen watchdog ends here
    const gen = captureGenRef.current;
    if (gen !== pttGenRef.current) return; // the conversation was reset while recording
    voiceTiming.annotate({
      kind: loop?.active ? "hands_free" : "tap",
      sttPath: typeof meta.localText === "string" ? "native" : "network",
    });
    if (typeof meta.localText === "string") {
      // On-device capture (tap turns only, behind the default-OFF flag): the words are already
      // final and no audio exists to upload.
      void transcribeAndSend(null, !!loop?.active, gen, meta.localText);
      return;
    }
    if (loop?.active) {
      // Hands-free: a capture with no voice is not worth a transcription call.
      if (!meta.heardVoice || !blob || blob.size < 2000) {
        loop.captureEnded(classifyCapture(false, null));
        return;
      }
      void transcribeAndSend(blob, true, gen);
      return;
    }
    // A double tap (stopped by hand at once, no voice heard) is not an utterance: no upload.
    if (blob && isAccidentalStop(meta.reason, meta.heardVoice, blob.size)) {
      toast("I didn't hear anything. Tap the mic and try again.", MIC_TOAST);
      return;
    }
    void transcribeAndSend(blob, false, gen);
  }

  async function transcribeAndSend(
    blob: Blob | null,
    inLoop = false,
    gen = pttGenRef.current,
    localText?: string,
  ) {
    const loop = loopRef.current;
    const silence = () => {
      if (!inLoop) toast("I didn't hear anything. Tap the mic and try again.", MIC_TOAST);
      else if (loop?.active) loop.captureEnded("silence");
    };
    const failed = () => {
      if (inLoop && loop?.active) loop.stop("error");
    };
    if (localText === undefined && (!blob || blob.size < 2000)) {
      silence();
      return;
    }
    setTranscribing(true);
    // A call that outlived a reset / Stop / unmount must not touch the loop, toasts or state.
    const stale = () => gen !== pttGenRef.current;
    // The mic can interrupt playback on iOS. Recover while STT runs, before
    // the first clip arrives, for both tap and hands-free turns.
    resumeReplyOutput();
    markVoice("stt_request_start"); // on-device capture already marked this stage: the first mark wins
    if (!inLoop) {
      cueSpokenRef.current = false;
      tapCueRef.current?.arm();
    }
    // A transcription that never answers must not leave the page on "Transcribing…" (the mic
    // button is disabled meanwhile): after sttTimeoutFor() the request is aborted and the turn
    // ends like any other failed transcription.
    let sttDeadline: Deadline | null = null;
    try {
      let text: string | undefined = localText;
      if (localText === undefined) {
        const form = new FormData();
        form.append("file", blob as Blob, "voice.wav");
        form.append("language", "en");
        const { data } = await supabase.auth.getSession();
        const token = data.session?.access_token;
        if (stale()) return;
        sttDeadline = startDeadline(sttTimeoutFor((blob as Blob).size));
        const res = await aiFetch("/api/stt", {
          method: "POST",
          body: form,
          headers: token ? { Authorization: `Bearer ${token}` } : undefined,
          signal: sttDeadline.signal,
        });
        if (stale()) return;
        micDiag.update({ sttStatus: res.status }); // debug panel only (a number, no body)
        if (!res.ok) {
          const refusal = await readAIRefusal(res);
          if (stale()) return;
          if (refusal) {
            toastAIRefusal(refusal, "I couldn't understand that. You can type your message instead.");
            if (refusal.kind === "daily_limit") {
              // One message (the toast above), no "something went wrong", mic released.
              onAllowanceRefused(refusal.nextFreeAt);
              return;
            }
          } else {
            toast.error("I couldn't understand that. You can type your message instead.", MIC_TOAST);
          }
          failed();
          return;
        }
        text = ((await res.json()) as { text?: string }).text;
        if (stale()) return;
        markVoice("stt_response");
        captureServerTiming("stt", res.headers); // page left or conversation reset
      }
      const heard = (text ?? "").trim();
      if (classifyCapture(true, heard) === "silence") {
        silence();
        return;
      }
      if (sendingRef.current) {
        // A reply is still streaming: never drop what the user said.
        setInput(heard);
        toast("A reply is still in progress. Your words are in the message box.", MIC_TOAST);
        failed();
        return;
      }
      // Never auto-listen around a crisis message, even before the card renders.
      if (inLoop && loop?.active && hasCrisisCue(heard)) loop.stop("crisis");
      lastTurnViaVoiceRef.current = true;
      const counted = inLoop && loop?.active;
      if (counted) loop.captureEnded("speech");
      replyFailedRef.current = false;
      replyFailReasonRef.current = "error";
      await handleSendRef.current(undefined, heard, true);
      if (counted && loop.active)
        loop.replyDone(speechOutstandingRef.current, !replyFailedRef.current, replyFailReasonRef.current);
    } catch {
      if (stale()) return;
      toast.error("I couldn't understand that. You can type your message instead.", MIC_TOAST);
      failed();
    } finally {
      sttDeadline?.clear();
      // Every exit without a reply (silence, refusal, error, stale) ends the cue's wait. A cue
      // already speaking is left to finish by itself.
      tapCueRef.current?.cancel();
      cueSpokenRef.current = false;
      // A stale call must not flip the flag of a newer transcription (reset/Stop already cleared it).
      if (!stale()) setTranscribing(false);
    }
  }
  /**
   * The server said the user's own AI allowance is used up. Remember it for the window
   * (so no spoken reply or new recording asks again), end hands-free without a second
   * message, and release the microphone. Idempotent.
   */
  function onAllowanceRefused(nextFreeAt?: string | null) {
    noteAllowanceRejected(Date.now(), nextFreeAt);
    const loop = loopRef.current;
    if (loop?.active) loop.stop("allowance");
    else micApiRef.current.release();
  }
  /** Ends a hands-free session from its Stop button (a tap on the mic itself may mean "continue"). */
  function handleStopHandsFree() {
    const loop = loopRef.current;
    if (loop?.active) stopAndDiscard(loop, micApiRef.current, "user");
    micApiRef.current.release();
  }
  async function handlePushToTalk() {
    const loop = loopRef.current;
    if (loop?.active && loop.needsTap) {
      // The one tap hands-free was waiting for: this gesture resumes the shared audio context and
      // reopens the microphone, and the SAME session continues.
      prepareVoicePlayback();
      if (loop.resumeFromTap()) {
        setHandsFreeNeedsTap(false);
        emitDebug("mic-start", "hands-free-resume");
        captureGenRef.current = pttGenRef.current;
        await micStart((blob, meta) => handleCaptureRef.current(blob, meta), { native: false });
        if (loop.active) {
          if (micGetState() !== "listening") loop.stop("error");
          else loop.markListening();
        }
      }
      return;
    }
    if (loop?.active) {
      // A tap ends hands-free. If the mic is open, what was said so far is sent.
      loop.stop("user");
      if (micApiRef.current.getState() === "listening") {
        await micStop();
      } else {
        micApiRef.current.cancel(); // also aborts a mic that is still opening
        try {
          stopSpeaking();
        } catch {
          /* noop */
        }
      }
      // Hands-free is over: close the microphone stream itself (the audio is already in the blob
      // that micStop handed to the page), so the OS recording indicator goes off.
      micApiRef.current.release();
      return;
    }
    if (micState === "listening") {
      // Stopping runs the onStop callback registered at start.
      await micStop();
      return;
    }
    if (transcribing) return;
    // AI permission is asked before the microphone opens, as live voice does.
    // When already granted this stays synchronous so the iOS tap gesture holds.
    if (getAIConsentState().status !== "granted") {
      const ok = await ensureAIConsent({ interactive: true });
      // ensureAIConsent lets "unknown" (a failed load) through, so decide on the status it left.
      const outcome = consentTapOutcome(ok, getAIConsentState().status);
      // The tap gesture is spent: say what happened instead of doing nothing. The mic opens
      // only on a later tap, and only once the status is "granted".
      if (outcome.kind === "tap_again") toast(outcome.message, MIC_TOAST);
      else toast.error(outcome.message, MIC_TOAST);
      return;
    }
    // The allowance was refused moments ago: do not record an utterance that STT and the
    // reply would refuse again. Say why once; the window ends by itself.
    if (isAllowanceCoolingDown()) {
      toastAIRefusal(
        describeAIRefusal(
          429,
          dailyLimitBody(
            allowanceNextFree() ? { nextFreeAt: allowanceNextFree() as string } : null,
          ),
          { native: isNativeApp() },
        ),
        "AI allowance used up.",
      );
      return;
    }
    // The meter's own number says less than one reply is left: STT is charged before the reply
    // gate, so recording now would burn units and still end in "used up". Refuse before the mic
    // opens. The server stays the authority (this only acts on a fresh, trustworthy snapshot).
    const preflight = voicePreflight(peekAllowanceSnapshot());
    if (preflight.blocked) {
      toast(preflight.message, MIC_TOAST);
      return;
    }
    try {
      stopSpeaking();
    } catch {
      /* noop */
    }
    prepareVoicePlayback();
    emitDebug("mic-start", "tap-to-talk");
    let handsFree = localPrefs.handsFreeEnabled;
    if (handsFree && !repliesAudibleNow()) {
      toast(stopMessage("muted") ?? "", MIC_TOAST);
      handsFree = false;
    }
    if (handsFree && loop) {
      loop.start();
      setHandsFreeActive(true);
    }
    // On-device recognition is offered to TAP turns only (and only behind its default-OFF flag):
    // hands-free restarts open the recorder themselves, without this option.
    captureGenRef.current = pttGenRef.current;
    await micStart((blob, meta) => handleCaptureRef.current(blob, meta), { native: !handsFree });
    if (handsFree && loop?.active) {
      // The mic would not open (blocked or failed): the banner explains, no loop.
      if (micGetState() !== "listening") loop.stop("user");
      else loop.markListening();
    }
  }

  async function handleMicTap() {
    setHandover(null);
    followRef.current = false;
    micTapRef.current = true;
    // Do not spend the first tap probing a disabled realtime session.
    if (import.meta.env.VITE_REALTIME_VOICE_ENABLED !== "1" || rt.voiceUnavailable ||
        localPrefs.handsFreeEnabled || loopRef.current?.active) {
      await handlePushToTalk();
      return;
    }
    if (realtimeActive) {
      await rt.disconnect();
      return;
    }
    // Interrupt any pending greeting/TTS so the session opens cleanly.
    try {
      stopSpeaking();
    } catch {
      /* noop */
    }
    prepareVoicePlayback();
    setInput("");
    emitDebug("mic-start");
    lastTurnViaVoiceRef.current = true;
    await rt.connect();
  }

  // Legacy hold-to-talk handlers reduced to a simple tap toggle. Realtime is
  // always-on while the session is connected, so hold-to-talk is unnecessary.
  const handleMicTapRef = useRef(handleMicTap);
  useEffect(() => {
    handleMicTapRef.current = handleMicTap;
  });
  async function cancelMicCapture() {
    await rt.disconnect();
  }
  function handleMicPointerDown() {
    /* no-op: tap toggle only */
  }
  function handleMicPointerUp() {
    /* no-op: tap toggle only */
  }
  function handleMicClick() {
    void handleMicTap();
  }

  // Slice 10 — assistant TTS helper. Delegates to the centralized speak()
  // gate which enforces voice prefs, quiet hours, and cancel-prior policy.
  async function speakIfEnabled(text: string, opts: { deviceOnly?: boolean } = {}) {
    tapCueRef.current?.cancel(); // this IS the reply: no cue after it
    const seq = ++speakSeqRef.current;
    speechOutstandingRef.current = true;
    await speak(text, {
      voice: prefs?.voiceId ?? null,
      source: "assistant_reply",
      ...(opts.deviceOnly ? { deviceOnly: true } : {}),
    });
    // speak() resolved: nothing of THIS call is left (a newer call owns the flag now).
    if (seq === speakSeqRef.current) speechOutstandingRef.current = false;
  }

  /** Phase D — replay an assistant message via the existing speak() gate. */
  function replayMessage(text: string) {
    void speak(text, { voice: prefs?.voiceId ?? null, source: "manual" });
  }

  // Slice 9 — central confirm path: record history (executing → completed/failed)
  // and narrate the outcome (when voice replies are allowed).
  async function runAction(
    action: CompanionAction,
  ): Promise<ReturnType<typeof executeAction> extends Promise<infer R> ? R : never> {
    tapCueRef.current?.cancel();
    const d = describeAction(action);
    track({ event: "action_started", kind: action.kind, destructive: isDestructive(action) });
    recordHistory({
      kind: action.kind,
      label: d.title,
      status: "executing",
      message: "Working…",
      snapshot: action,
    });
    const result = await executeAction(action, execCtx);
    recordHistory({
      kind: action.kind,
      label: d.title,
      status: result.ok ? "completed" : "failed",
      message: result.message,
      errorKind: result.error?.kind,
      snapshot: action,
    });
    if (result.ok) {
      track({ event: "action_completed", kind: action.kind });
    } else {
      track({ event: "action_failed", kind: action.kind, reason: result.error?.kind });
    }
    void speakIfEnabled(narrate(action, result));
    return result;
  }

  async function confirmAction(messageIndex: number) {
    const msg = messages[messageIndex];
    if (!msg?.action) return;
    setActionBusy(messageIndex);
    try {
      const result = await runAction(msg.action);
      setMessages((cur) =>
        cur.map((m, i) => (i === messageIndex ? { ...m, actionDone: result } : m)),
      );
    } finally {
      setActionBusy(null);
    }
  }
  function cancelAction(messageIndex: number) {
    const msg = messages[messageIndex];
    if (msg?.action) {
      const d = describeAction(msg.action);
      recordHistory({
        kind: msg.action.kind,
        label: d.title,
        status: "cancelled",
        message: "Cancelled.",
        snapshot: msg.action,
      });
      track({ event: "action_cancelled", kind: msg.action.kind });
    }
    setMessages((cur) =>
      cur.map((m, i) =>
        i === messageIndex ? { ...m, actionDone: { ok: false, message: "Cancelled." } } : m,
      ),
    );
  }

  /** Slice 9 — retry from action history. Re-proposes the action as a fresh card. */
  function handleRetry(action: CompanionAction) {
    const d = describeAction(action);
    setMessages((cur) => [
      ...cur,
      { role: "assistant", content: `Retrying: ${d.title}`, action, actionDone: null },
    ]);
  }

  /** Push an assistant message that proposes an action (with confirmation card). */
  function proposeAction(base: Msg[], action: CompanionAction, leading?: string) {
    const d = describeAction(action);
    const content = leading ?? d.title;
    setMessages([...base, { role: "assistant", content, action, actionDone: null }]);
    void speakIfEnabled(content);
  }

  function handleQuickAction(id: CompanionQuickActionId) {
    switch (id) {
      case "fall_asleep":
      case "calm_down":
        setBreathingOpen(true);
        return;
      case "sleep_sounds":
        navigate({ to: "/sleep" }).catch(() => undefined);
        return;
      case "review_sleep":
        navigate({ to: "/health" }).catch(() => undefined);
        return;
      case "plan_morning":
        void handleSend(undefined, "Plan my morning");
        return;
      case "smart_alarm":
        void handleSend(undefined, "Help me set a smart alarm for tomorrow");
        return;
    }
  }

  const unansweredRef = useRef(from?.send ?? null);
  useEffect(() => {
    const text = unansweredRef.current;
    if (!text || !signedIn) return;
    unansweredRef.current = null;
    const draft = input;
    void handleSend(undefined, text);
    setInput(draft); // sending empties the message box
  }, [signedIn]); // eslint-disable-line react-hooks/exhaustive-deps

  async function handleSend(e?: React.FormEvent, override?: string, microphone = false) {
    const fromForm = !!e;
    e?.preventDefault();
    const text = (override ?? input).trim();
    if (fromForm) lastTurnViaVoiceRef.current = false;
    // Gate only on send-in-flight and empty text. companionOn used to gate
    // here, which silently swallowed every voice turn for users who hadn't
    // toggled Companion Mode on — root cause of "Nova never replies".
    if (!text) return;
    // Local crisis-cue check first: before the `sending` guard, intent
    // routing, the AI consent gate and any AI or network call, so the crisis
    // line shows with or without AI permission, even while a reply is still
    // streaming. It never stops the conversation.
    const crisis = showCardOnCrisis(text, () => setCrisisCard(true));
    if (sending) return;
    const baseMessages: Msg[] = [...messages, { role: "user", content: text }];
    setMessages(baseMessages);
    followRef.current = !microphone && !crisis;
    setInput("");
    // Phase E — clear any prior "Voice unavailable" badge as a new turn begins.
    setVoiceStatus((s) => (s === "failed" ? "idle" : s));

    // Pending text-based yes/no fallback (kept for accessibility & voice flows).
    if (pendingSoundIntent) {
      if (isYes(text)) {
        const action = intentToAction(pendingSoundIntent);
        setPendingSoundIntent(null);
        if (action) {
          const result = await runAction(action);
          setMessages([
            ...baseMessages,
            { role: "assistant", content: result.message, action, actionDone: result },
          ]);
        }
        return;
      }
      if (isNo(text)) {
        setPendingSoundIntent(null);
        const reply = "Okay, cancelled.";
        setMessages([...baseMessages, { role: "assistant", content: reply }]);
        void speakIfEnabled(reply);
        return;
      }
      setPendingSoundIntent(null);
    }

    // The iPhone app has no wake alarm: say so at once, before the AI could
    // answer as if one had been set.
    const noAlarm = crisis ? null : alarmNotice();
    if (noAlarm && parseIntent(text).intent.kind === "wake_at") {
      setMessages([...baseMessages, { role: "assistant", content: noAlarm }]);
      void speakIfEnabled(noAlarm);
      return;
    }

    // A crisis message is never turned into a sound, alarm or other action.
    // Slice 8 — action-first routing. Parse intent; if it maps to a known action
    // and suggestions are enabled, propose it (never auto-execute when
    // requireActionConfirmation is on).
    if (localPrefs.actionSuggestionsEnabled && !crisis) {
      try {
        const parsed = parseIntent(text);
        const favoriteSlug = hintsQ.data?.favoriteSoundTrack;
        const wantsBedtime =
          parsed.intent.kind === "sleep_mode" || parsed.intent.kind === "goodnight";

        // Memory-aware bedtime offer (once per session).
        if (memoryOn && !memoryOfferUsed && wantsBedtime && favoriteSlug) {
          const track = TRACKS.find((t) => t.slug === favoriteSlug);
          if (track) {
            setMemoryOfferUsed(true);
            proposeAction(
              baseMessages,
              { kind: "play_track", slug: track.slug, label: track.label },
              `You usually use ${track.label} before bed. Want me to start it?`,
            );
            return;
          }
        }

        const action = intentToAction(parsed.intent);
        if (action && parsed.confidence >= 0.6) {
          // Compound: "play rain for 30 minutes" → add timer minutes to action.
          if (action.kind === "play_track") {
            const m =
              text.match(/\bfor\s+(\d{1,3})\s*(?:min|mins|minute|minutes|m)\b/i) ??
              text.match(/\b(\d{1,3})\s*(?:min|mins|minute|minutes|m)\b/i);
            if (m) {
              const minutes = Math.max(1, Math.min(180, parseInt(m[1], 10)));
              proposeAction(baseMessages, { ...action, minutes });
              return;
            }
          }
          // Slice 9 — auto-run only when: confirmations off, action is non-destructive, AND it's navigation.
          if (
            !localPrefs.requireActionConfirmation &&
            !isDestructive(action) &&
            describeAction(action).isNavigation
          ) {
            const result = await runAction(action);
            setMessages([
              ...baseMessages,
              { role: "assistant", content: result.message, action, actionDone: result },
            ]);
            return;
          }
          proposeAction(baseMessages, action);
          return;
        }
      } catch (err) {
        console.warn("[companion] intent parse error", err);
      }
    }

    setSending(true);
    abortRef.current?.abort();
    const ac = new AbortController();
    abortRef.current = ac;
    let aiDeadline: Deadline | null = null;

    try {
      // A crisis message is never forwarded to an AI provider, with or without
      // AI permission: it gets the crisis card (already shown above; keep this
      // after showCardOnCrisis) and a static caring reply, before the session
      // check so it works signed out or offline. No data-sharing
      // prompt, nothing is sent; the user can keep typing.
      if (!shouldSendToAI(crisis)) {
        setMessages([...baseMessages, { role: "assistant", content: CRISIS_LOCAL_REPLY }]);
        void speakIfEnabled(CRISIS_LOCAL_REPLY);
        return;
      }
      const token = session?.access_token;
      if (!token) {
        emitDebug("auth-missing", "ai-no-token");
        toast.info("Please sign in again before messaging your Companion.");
        setMessages([
          ...baseMessages,
          {
            role: "assistant",
            content:
              "I need your signed-in session before I can reach the AI backend. Please sign in again, then try once more.",
          },
        ]);
        replyFailedRef.current = true;
        track({ event: "voice_turn_failed", stage: "auth" });
        return;
      }
      emitDebug("ai-req");
      voiceTiming.markAiRequest(undefined, fromForm);
      // A reply that never starts, or stalls part-way, must not keep the page "thinking" for
      // good: AI_IDLE_TIMEOUT_MS without a new piece aborts the request (same controller as Stop).
      // Armed only when AI permission is already granted: otherwise aiFetch() opens the permission
      // dialog first, and the time the user spends reading it is not a stalled reply.
      if (getAIConsentState().status === "granted")
        aiDeadline = startDeadline(AI_IDLE_TIMEOUT_MS, { controller: ac });
      const resp = await aiFetch("/api/ai", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
        signal: ac.signal,
        body: JSON.stringify({
          intent: "coach",
          // Earlier crisis messages stay on screen but are not sent as history.
          messages: withoutCrisisTurns(baseMessages),
          surface: "voice",
          microphone,
          localTime: new Date().toISOString(),
          timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
          context: { surface: "companion", companion_name: aiName, max_tokens: 180 },
        }),
      });

      if (!ac.signal.aborted) captureServerTiming("ai", resp.headers);
      // The server found a crisis cue the device check did not: show the card too.
      if (resp.headers.get("x-crisis-support") === "1") {
        followRef.current = false; // do not scroll away from the help card
        setCrisisCard(true);
      }
      if (!resp.ok || !resp.body) {
        emitHttpStatus({ endpoint: "/api/ai", status: resp.status, at: Date.now() });
        emitDebug("ai-fail", `${resp.status}`);
        // The reason comes from the server's `code`, never from the status: a
        // provider rate limit or a per-minute pause is not the user's limit.
        const consentRefused = isAIConsentRefusal(resp);
        const refusal = await readAIRefusal(resp);
        const fallback = consentRefused
          ? "Your message is still here, but it wasn't sent: AI features are off. Allow AI data sharing (Profile → Privacy) and try again."
          : refusal.chatMessage ||
            "I heard you, but I couldn't reach my AI brain just now. Your message is still here — try again in a moment or type below.";
        // Upgrade prompt: only for the user's own allowance, never inside the
        // iPhone app (Guideline 3.1.1). Both rules live in toastAIRefusal.
        tapCueRef.current?.cancel();
        toastAIRefusal(refusal, "Companion is unavailable");
        setMessages([...baseMessages, { role: "assistant", content: fallback }]);
        replyFailedRef.current = true;
        if (refusal.kind === "daily_limit") {
          // Not spoken (the next TTS request would be refused too); the loop ends as
          // "allowance" and the mic is released. See onAllowanceRefused.
          replyFailReasonRef.current = "allowance";
          noteAllowanceRejected(Date.now(), refusal.nextFreeAt);
          if (!loopRef.current?.active) micApiRef.current.release();
        }
        track({ event: "voice_turn_failed", stage: "ai" });
        return;
      }

      setMessages([...baseMessages, { role: "assistant", content: "" }]);
      // Phase D — early speech: start a fresh TTS turn, then enqueue the
      // first complete sentence as soon as it streams in. Remaining text
      // is enqueued after streaming completes; chunks play sequentially.
      // A "one moment" cue that is already speaking is not cut: the first reply chunk queues
      // behind it and its clip is fetched meanwhile.
      if (!cueSpokenRef.current) beginSpeakTurn();
      // Sentence chunks are released the moment they are final (the first one
      // small, so audio starts while the model is still writing); the speech
      // scheduler requests them from the TTS provider two ahead of playback
      // and plays them back to back. See lib/companion/speech-chunker.ts and
      // speech-scheduler.ts. `bulletsToProse()` still runs over each chunk so
      // list markers and "header:" patterns don't become one-line clips.
      const chunker = new StreamingChunker();
      const speakChunks = (chunks: SpeechChunk[]) => {
        for (const c of chunks) {
          const segment = bulletsToProse(c.text).trim();
          if (segment) {
            // The first real sentence is on its way: a cue that has not started never will.
            tapCueRef.current?.cancel();
            // Only a chunk that was really queued will ever report "turn ended".
            if (
              speakQueued(segment, {
                voice: prefs?.voiceId ?? null,
                source: "assistant_reply",
                preChunked: true,
                pauseAfterMs: c.pauseAfterMs,
              })
            ) {
              speechOutstandingRef.current = true;
            }
          }
        }
      };
      const reader = resp.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      let assistant = "";
      let cut = false;
      let done = false;

      while (!done) {
        let piece: Awaited<ReturnType<typeof reader.read>>;
        try {
          piece = await reader.read();
        } catch (err) {
          // The stream stalled after part of the reply arrived: keep (and speak) what is here
          // instead of replacing it with an error.
          if (aiDeadline?.timedOut() && assistant) break;
          throw err;
        }
        aiDeadline?.touch();
        const { done: rDone, value } = piece;
        if (rDone) break;
        buffer += decoder.decode(value, { stream: true });
        let nl: number;
        while ((nl = buffer.indexOf("\n")) !== -1) {
          let line = buffer.slice(0, nl);
          buffer = buffer.slice(nl + 1);
          if (line.endsWith("\r")) line = line.slice(0, -1);
          if (!line.startsWith("data: ")) continue;
          const json = line.slice(6).trim();
          if (json === "[DONE]") {
            done = true;
            break;
          }
          try {
            const evt = JSON.parse(json) as {
              choices?: { delta?: { content?: string }; finish_reason?: string | null }[];
            };
            const choice = evt.choices?.[0];
            const delta = choice?.delta?.content;
            if (delta) {
              if (!assistant) {
                emitDebug("ai-first-token");
                markVoice("ai_first_token");
              }
              assistant += delta;
              setMessages([...baseMessages, { role: "assistant", content: assistant }]);
            }
            // A one-sentence response has no next sentence to trigger playback.
            // Start synthesis at the model's stop frame, even if usage or [DONE]
            // is delayed. Keep reading for accounting. A second flush is empty.
            const final = choice?.finish_reason === "stop";
            if (choice?.finish_reason === "length") cut = true;
            if (delta || final) speakChunks(chunker.push(delta ?? "", final));
          } catch {
            /* noop */
          }
        }
      }
      // Stopped at the length limit in the middle of a sentence: never without a word about it.
      if (cut && !isEmptyReply(assistant)) {
        assistant += CUT_REPLY_LINE;
        setMessages([...baseMessages, { role: "assistant", content: assistant }]);
        speakChunks(chunker.push(CUT_REPLY_LINE));
      }
      // Flush whatever is left of the reply (the last, possibly short, sentence).
      speakChunks(chunker.flush());
      emitDebug("ai-done", `${assistant.length}c`);
      markVoice("ai_done");
      if (isEmptyReply(assistant)) {
        // A stream that ends with no text: say so in the chat and aloud (never a
        // blank bubble), and end a hands-free session instead of listening to silence.
        setMessages([...baseMessages, { role: "assistant", content: EMPTY_REPLY_MESSAGE }]);
        replyFailedRef.current = true;
        track({ event: "voice_turn_failed", stage: "ai" });
        // One notice (the chat line), read out by the phone's own voice: no paid TTS request.
        void speakIfEnabled(EMPTY_REPLY_MESSAGE, { deviceOnly: true });
      }
    } catch (e) {
      tapCueRef.current?.cancel();
      // Stop / a newer message aborts quietly; a reply that timed out is a failure like any other.
      const timedOut = aiDeadline?.timedOut() === true;
      if ((e as { name?: string })?.name !== "AbortError" || timedOut) {
        emitDebug("ai-fail", timedOut ? "timeout" : ((e as { message?: string })?.message ?? "err"));
        toast.error(!timedOut && e instanceof Error ? e.message : "Something went wrong");
        setMessages([
          ...baseMessages,
          {
            role: "assistant",
            content:
              "I heard you, but the connection dropped before I could answer. Try again in a moment or type below.",
          },
        ]);
        replyFailedRef.current = true;
        track({ event: "voice_turn_failed", stage: "ai" });
      }
    } finally {
      aiDeadline?.clear();
      setSending(false);
      abortRef.current = null;
    }
  }

  function handleStop() {
    if (loopRef.current) stopAndDiscard(loopRef.current, micApiRef.current);
    pttGenRef.current += 1; // a transcript still in flight is dropped, not sent and spoken
    tapCueRef.current?.cancel();
    setTranscribing(false);
    abortRef.current?.abort();
    stopSpeaking();
    setSending(false);
  }

  function handleHardReset() {
    if (loopRef.current) stopAndDiscard(loopRef.current, micApiRef.current);
    pttGenRef.current += 1;
    tapCueRef.current?.cancel();
    abortRef.current?.abort();
    stopSpeaking();
    setSending(false);
    setTranscribing(false);
    setVoiceStatus("idle");
    setOrbState("idle");
    setMessages([]);
    setInput("");
    emitDebug("reset");
  }

  // ─── Render ─────────────────────────────────────────────────────
  if (signedIn === null) {
    return (
      <main className="mx-auto flex min-h-[70vh] w-full max-w-md flex-col items-center justify-center gap-4 px-5 py-12 text-center">
        <Loader2 className="h-10 w-10 animate-spin text-primary" />
        <h1 className="text-2xl font-semibold">Checking your secure session</h1>
        <p className="text-sm text-muted-foreground">
          Nova will not call any protected backend service until your Supabase session and auth
          token are loaded.
        </p>
        <DebugHUD
          signedIn={null}
          companionOn={false}
          prefsLoaded={false}
          micState="not-mounted"
          voiceStatus="not-mounted"
          orbState="auth-loading"
          greetShown={false}
          onReset={handleHardReset}
        />
      </main>
    );
  }

  if (signedIn === false) {
    return (
      <main className="mx-auto flex min-h-[70vh] w-full max-w-md flex-col items-center justify-center gap-4 px-5 py-12 text-center">
        <Sparkles className="h-10 w-10 text-primary" />
        <h1 className="text-2xl font-semibold">Sign in to meet your Companion</h1>
        <p className="text-sm text-muted-foreground">
          Your private AI needs an authenticated session before it can load personal guidance.
        </p>
        <Button asChild>
          <Link to="/auth">Sign in</Link>
        </Button>
        <DebugHUD
          signedIn={false}
          companionOn={false}
          prefsLoaded={false}
          micState="not-mounted"
          voiceStatus="not-mounted"
          orbState="signed-out"
          greetShown={false}
          onReset={handleHardReset}
        />
      </main>
    );
  }

  return (
    <main className="mx-auto flex min-h-[100dvh] w-full max-w-md flex-col px-4 pb-[max(env(safe-area-inset-bottom),1rem)] pt-6 sm:max-w-lg">
      {/* Header */}
      <header className="mb-4 flex items-center justify-between">
        <div>
          <p className="text-[11px] uppercase tracking-[0.25em] text-muted-foreground">Companion</p>
          <h1 className="text-xl font-semibold leading-tight">{aiName}</h1>
        </div>
        <div className="flex items-center gap-1">
          <ActionHistorySheet onRetry={handleRetry} />
          <Sheet>
            <SheetTrigger asChild>
              <Button variant="ghost" size="icon" aria-label="Companion settings">
                <Settings2 className="h-5 w-5" />
              </Button>
            </SheetTrigger>
            <SheetContent side="bottom" className="max-h-[85dvh] overflow-y-auto rounded-t-2xl">
              <SheetHeader className="text-left">
                <SheetTitle>Companion settings</SheetTitle>
                <SheetDescription>
                  {isNativeApp()
                    ? "Choose how your Companion behaves."
                    : "Foundation controls. Advanced memory and integrations come later."}
                </SheetDescription>
              </SheetHeader>
              <div className="mt-4 space-y-5">
                <div className="flex items-center justify-between gap-4">
                  <div>
                    <Label htmlFor="companion-toggle" className="text-sm font-medium">
                      Companion Mode
                    </Label>
                    <p className="text-xs text-muted-foreground">
                      Warmer tone, follow-up questions, personal presence.
                    </p>
                  </div>
                  <Switch
                    id="companion-toggle"
                    checked={companionOn}
                    onCheckedChange={(v) =>
                      savePref.mutate({ assistantMode: v ? "companion" : "coach" })
                    }
                  />
                </div>

                <div className="space-y-2">
                  <Label htmlFor="ai-name" className="text-sm font-medium">
                    Your AI&apos;s name
                  </Label>
                  <Input
                    id="ai-name"
                    defaultValue={aiName}
                    maxLength={40}
                    placeholder="RestPilot"
                    onBlur={(e) => {
                      const v = e.currentTarget.value.trim() || "RestPilot";
                      if (v !== aiName) savePref.mutate({ assistantName: v });
                    }}
                  />
                  <p className="text-xs text-muted-foreground">
                    Up to 40 characters. Used in greetings and replies.
                  </p>
                </div>

                <div className="flex items-start justify-between gap-4 rounded-lg border border-border/60 bg-muted/30 p-3">
                  <div>
                    <Label
                      htmlFor="memory-toggle"
                      className="text-sm font-medium flex items-center gap-2"
                    >
                      <Shield className="h-4 w-4 text-primary" /> Memory consent
                    </Label>
                    <p className="mt-1 text-xs text-muted-foreground">
                      Off by default. When on, your Companion may remember the things you confirm.
                      Review or delete anything in{" "}
                      <Link to="/memory" className="underline">
                        Memory
                      </Link>
                      .
                    </p>
                  </div>
                  <Switch
                    id="memory-toggle"
                    checked={memoryOn}
                    onCheckedChange={(v) => savePref.mutate({ memoryEnabled: v })}
                  />
                </div>

                <div className="rounded-lg border border-border/60 bg-muted/30 p-3">
                  <p className="text-sm font-medium">Voice &amp; actions</p>
                  <p className="mt-0.5 text-xs text-muted-foreground">
                    Mic is only used when you tap it. No background listening.
                  </p>
                  <div className="mt-3 space-y-3">
                    <div className="flex items-center justify-between gap-3">
                      <Label htmlFor="va-voice-in" className="text-sm">
                        Voice input
                      </Label>
                      <Switch
                        id="va-voice-in"
                        checked={localPrefs.voiceInputEnabled}
                        onCheckedChange={(v) => updateLocal({ voiceInputEnabled: v })}
                      />
                    </div>
                    <div className="flex items-center justify-between gap-3">
                      <Label htmlFor="va-voice-out" className="text-sm">
                        Voice replies
                      </Label>
                      <Switch
                        id="va-voice-out"
                        checked={localPrefs.voiceRepliesEnabled}
                        onCheckedChange={(v) => updateLocal({ voiceRepliesEnabled: v })}
                      />
                    </div>
                    <div className="flex items-center justify-between gap-3">
                      <Label htmlFor="va-hands-free" className="text-sm">
                        Hands-free conversation
                      </Label>
                      <Switch
                        id="va-hands-free"
                        checked={localPrefs.handsFreeEnabled}
                        onCheckedChange={(v) => updateLocal({ handsFreeEnabled: v })}
                      />
                    </div>
                    <div className="flex items-center justify-between gap-3">
                      <Label htmlFor="va-actions" className="text-sm">
                        Action suggestions
                      </Label>
                      <Switch
                        id="va-actions"
                        checked={localPrefs.actionSuggestionsEnabled}
                        onCheckedChange={(v) => updateLocal({ actionSuggestionsEnabled: v })}
                      />
                    </div>
                    <div className="flex items-center justify-between gap-3">
                      <Label htmlFor="va-confirm" className="text-sm">
                        Always confirm before acting
                      </Label>
                      <Switch
                        id="va-confirm"
                        checked={localPrefs.requireActionConfirmation}
                        onCheckedChange={(v) => updateLocal({ requireActionConfirmation: v })}
                      />
                    </div>
                    <Link to="/settings/companion" className="block text-xs text-primary underline">
                      More voice &amp; quiet-hours settings →
                    </Link>
                  </div>
                </div>

                <div className="rounded-lg border border-border/60 p-3 text-xs text-muted-foreground">
                  <p className="font-medium text-foreground">Privacy</p>
                  <p className="mt-1">
                    Conversations stay on your account. We never sell your data.{" "}
                    <Link to="/legal/privacy" className="underline">
                      Privacy policy
                    </Link>
                  </p>
                </div>
              </div>
            </SheetContent>
          </Sheet>
        </div>
      </header>

      {/* The server's AI allowance: a line only when it is nearly used up. */}
      <AllowanceNotice />

      {/* First-launch Companion intro (auto-shown once per device). */}
      <CompanionIntroSheet />

      {/* Mic permission blocked — clear, dismissible, never a silent failure. */}
      {micState === "denied" && !micBannerDismissed && (
        <div
          role="status"
          className="mb-2 flex items-start gap-2 rounded-xl border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-100"
        >
          <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-300" />
          <div className="flex-1">
            <p className="font-semibold">Microphone is blocked.</p>
            <p className="mt-0.5 text-amber-100/80">
              Enable mic access in your browser settings — or just type below, it works the same.
            </p>
          </div>
          <button
            type="button"
            onClick={() => setMicBannerDismissed(true)}
            className="rounded-full p-1 text-amber-200/80 hover:bg-amber-500/20 hover:text-amber-100"
            aria-label="Dismiss"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}

      {/* Companion orb + greeting */}
      <section className="flex flex-col items-center gap-3 pb-4 pt-2">
        <div className="relative">
          <button
            type="button"
            onClick={() => {
              emitDebug("tap", `mic=${micState}`);
              if (loopRef.current?.active) {
                void handlePushToTalk(); // a tap ends hands-free
                return;
              }
              if (sending) return;
              const focusComposer = () => {
                track({ event: "avatar_tap_to_talk", result: "fallback" });
                const el = document.querySelector<HTMLTextAreaElement | HTMLInputElement>(
                  "[data-companion-composer] textarea, [data-companion-composer] input",
                );
                el?.focus();
              };
              if (!localPrefs.voiceInputEnabled) {
                focusComposer();
                return;
              }
              if (micState === "denied") {
                // A refusal is not permanent: the user may have allowed the microphone since
                // (iOS Settings, or the prompt on this very tap). Ask again inside this tap; only
                // if it is refused again does the tap fall back to the message box as before.
                void handleMicTap().then(() => {
                  if (micApiRef.current.getState() === "denied") focusComposer();
                });
                return;
              }
              track({
                event: "avatar_tap_to_talk",
                result: micState === "listening" ? "stopped" : "started",
              });
              void handleMicTap();
            }}
            className="rounded-full transition active:scale-[0.97] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
            aria-label={
              micState === "listening"
                ? "Stop listening"
                : `Tap to talk — ${avatarStateLabel(orbState)}`
            }
            aria-pressed={micState === "listening"}
          >
            <PilotPortrait
              state={orbToPortrait(orbState, micState === "listening")}
              size="xl"
              eager
            />
            <span className="sr-only">{`Pilot — ${avatarStateLabel(orbState)}`}</span>
          </button>
        </div>
        {/* Reserved presence slot — fixed height prevents column reflow. */}
        <div className="mt-2 flex h-9 items-center justify-center">
          {voiceStatus === "speaking" ? (
            <button
              type="button"
              onClick={() => {
                stopSpeaking();
                setVoiceStatus("idle");
              }}
              className="inline-flex items-center gap-1.5 rounded-full border border-primary/40 bg-primary/15 px-3 py-1 text-xs font-medium text-primary-foreground shadow-sm transition active:scale-[0.97]"
              aria-label="Stop speaking"
            >
              <Square className="h-3 w-3" aria-hidden />
              Stop
            </button>
          ) : voiceStatus === "failed" ? (
            <p
              role="status"
              className="inline-flex items-center gap-1 rounded-full border border-amber-500/30 bg-amber-500/10 px-2.5 py-0.5 text-[11px] font-medium text-amber-200"
            >
              <span aria-hidden className="inline-block h-1.5 w-1.5 rounded-full bg-amber-300" />
              {ttsBadgeLabel(voiceFailReason)}
            </p>
          ) : null}
        </div>

        {voiceDebug.enabled && (
          <VoiceTimingReadout onClose={() => voiceDebug.setEnabled(false)} />
        )}

        {voiceSkipped && (
          <button
            type="button"
            onClick={() => {
              if (voiceSkipped === "disabled") {
                updateLocal({ voiceRepliesEnabled: true });
                setVoiceSkipped(null);
                toast.success("Aura's voice is on.");
                // Replay the last assistant message so the user immediately hears voice.
                const last = [...messages].reverse().find((m) => m.role === "assistant");
                if (last?.content) {
                  prepareVoicePlayback();
                  void speak(last.content, { voice: prefs?.voiceId ?? null, source: "manual" });
                }
              } else if (voiceSkipped === "quiet_hours") {
                setVoiceSkipped(null);
              } else {
                // autoplay_blocked / playback_error / tts_*: this tap IS the user gesture iOS
                // asked for, so retry the last reply right now (providers, then device voice).
                // Forget earlier provider failures so the retry really tries them again.
                resetTtsProviderHealth();
                setVoiceSkipped(null);
                const last = [...messages].reverse().find((m) => m.role === "assistant");
                if (last?.content) {
                  prepareVoicePlayback();
                  void speak(last.content, { voice: prefs?.voiceId ?? null, source: "manual" });
                }
              }
            }}
            className="mx-auto mt-2 flex max-w-[20rem] items-center gap-2 rounded-xl border border-primary/30 bg-primary/10 px-3 py-2 text-left text-xs text-foreground/90 transition hover:bg-primary/15"
          >
            <VolumeX className="h-4 w-4 shrink-0 text-primary" />
            <span className="flex-1">
              {voiceSkipped === "disabled" && (
                <>
                  🔇 Voice is currently turned off.{" "}
                  <span className="font-medium underline">Tap here to enable Aura's voice.</span>
                </>
              )}
              {voiceSkipped === "quiet_hours" && (
                <>
                  🌙 Quiet Hours is on — Aura is staying silent. Adjust in settings if you'd like
                  voice back.
                </>
              )}
              {(voiceSkipped === "autoplay_blocked" ||
                voiceSkipped === "playback_error" ||
                voiceSkipped.startsWith("tts_")) && (
                <>
                  {voiceSkipped === "autoplay_blocked" ? "🔈" : "⚠️"}{" "}
                  {ttsReasonMessage(voiceSkipped.replace(/^tts_/, ""))}
                </>
              )}
            </span>
          </button>
        )}

        <div className="mt-4 text-center">
          {(() => {
            const name = firstName(prefs ?? ({} as Prefs));
            // mountedGreeting is set in a useEffect below — server and first
            // client render show a time-neutral greeting so hydration matches;
            // the time-aware one appears one frame later.
            const g = mountedGreeting ? timeGreeting(name) : { hi: `Hi, ${name}.`, sub: "" };
            return (
              <>
                <p className="text-base font-medium">{g.hi}</p>
                <p className="mt-0.5 text-sm text-muted-foreground">
                  {companionOn ? g.sub : "Turn on Companion Mode to start chatting."}
                </p>
              </>
            );
          })()}
        </div>
      </section>

      {/* Slice 5 — pending memory proposals (non-intrusive). */}
      {memoryOn && pendingProposalCount > 0 && (
        <Link
          to="/memory"
          className="mb-1 inline-flex items-center justify-center gap-2 self-center rounded-full border border-primary/40 bg-primary/10 px-3 py-1 text-xs font-medium text-primary hover:bg-primary/15"
        >
          <Sparkles className="h-3 w-3" />
          {pendingProposalCount === 1
            ? "1 thing to remember →"
            : `${pendingProposalCount} things to remember →`}
        </Link>
      )}

      {/* Slice 7 — Smart Day & Evening Intelligence: time-of-day brief */}
      {signedIn === true && prefsQ.isSuccess && prefs?.onboarded && (
        <DailyBrief
          prefs={prefs ?? null}
          signedIn={true}
          forcedPeriod={search.period ?? (forcedMorning() ? "morning" : undefined)}
        />
      )}

      {/* Companion off — gentle CTA */}
      {!companionOn && (
        <Card className="mt-2 border-primary/20 bg-primary/5 p-4">
          <div className="flex items-start gap-3">
            <Sparkles className="mt-0.5 h-5 w-5 text-primary" />
            <div className="flex-1">
              <p className="text-sm font-medium">Meet your Companion</p>
              <p className="mt-1 text-xs text-muted-foreground">
                A warmer, on-call AI that knows your rest patterns. You can turn it off anytime.
              </p>
            </div>
            <Button
              size="sm"
              onClick={() => savePref.mutate({ assistantMode: "companion" })}
              disabled={savePref.isPending}
            >
              Turn on
            </Button>
          </div>
        </Card>
      )}

      {/* Conversation list */}
      <div
        ref={listRef}
        role="log"
        aria-live="polite"
        aria-relevant="additions"
        aria-busy={sending}
        className={cn(
          "mt-4 flex-1 scroll-mb-56 space-y-3 overflow-y-auto rounded-2xl border border-border/40 bg-background/40 p-3",
          !companionOn && "opacity-60",
        )}
        // A long conversation scrolls in here, so the newest answer stays in reach.
        style={{ minHeight: 220, maxHeight: "55dvh" }}
      >
        {messages.length === 0 && (
          <div className="space-y-4 px-1 py-2">
            {companionOn ? (
              <>
                <WindDownQuickAction onStart={() => setBreathingOpen(true)} />
                <div>
                  <p className="mb-3 text-center text-[11px] uppercase tracking-[0.18em] text-muted-foreground/80">
                    Quick actions
                  </p>
                  <CompanionQuickGrid disabled={sending} onAction={(id) => handleQuickAction(id)} />
                </div>
              </>
            ) : (
              <p className="text-center text-xs text-muted-foreground">
                Conversations are paused while Companion Mode is off.
              </p>
            )}
          </div>
        )}

        {messages.map((m, i) => (
          <div
            key={i}
            className={cn("flex flex-col", m.role === "user" ? "items-end" : "items-start")}
          >
            <div
              className={cn(
                "max-w-[85%] rounded-2xl px-3.5 py-2 text-sm leading-relaxed",
                m.role === "user"
                  ? "whitespace-pre-wrap bg-primary text-primary-foreground"
                  : "bg-muted text-foreground",
              )}
            >
              {m.role === "assistant" ? (
                m.content ? (
                  <MarkdownMessage content={m.content} />
                ) : sending && i === messages.length - 1 ? (
                  <ThinkingShimmer />
                ) : null
              ) : (
                m.content
              )}
            </div>

            {m.role === "assistant" && m.content && !(sending && i === messages.length - 1) && (
              <button
                type="button"
                onClick={() => replayMessage(m.content)}
                className="mt-1 inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[10px] text-muted-foreground transition hover:text-foreground"
                aria-label="Replay this reply"
                title="Replay"
              >
                <Volume1 className="h-3 w-3" />
                Replay
              </button>
            )}

            {m.role === "assistant" && m.action && (
              <div className="w-full max-w-[85%]">
                <ActionCard
                  action={m.action}
                  busy={actionBusy === i}
                  done={m.actionDone ?? null}
                  onConfirm={() => confirmAction(i)}
                  onCancel={() => cancelAction(i)}
                />
              </div>
            )}
          </div>
        ))}
      </div>

      {/* Below the conversation, not over it. */}
      {companionOn && messages.length >= 2 && messages.length <= 6 && (
        <div className="-mx-4 mt-2">
          <CompanionQuickGrid
            compact
            className="mx-0 px-4"
            disabled={sending}
            onAction={(id) => handleQuickAction(id)}
          />
        </div>
      )}

      {/* Hands-free: running session pill, and the toggle (default off, remembered on this device). */}
      {localPrefs.voiceInputEnabled && (
        <div className="mt-2 flex flex-col items-center gap-1 text-xs text-muted-foreground">
          {handsFreeActive && handsFreeNeedsTap ? (
            <div className="flex items-center gap-2" role="status" aria-live="polite" data-testid="hands-free-needs-tap">
              <span className="font-medium text-foreground/90">Tap to continue hands-free</span>
              <button
                type="button"
                onClick={() => void handlePushToTalk()}
                className="rounded-full border border-border bg-primary px-2.5 py-1 text-[11px] font-semibold text-primary-foreground"
                aria-label="Continue hands-free conversation"
              >
                Continue
              </button>
              <button
                type="button"
                onClick={handleStopHandsFree}
                className="rounded-full border border-border px-2.5 py-1 text-[11px] font-semibold text-foreground hover:bg-muted"
                aria-label="Stop hands-free conversation"
              >
                Stop
              </button>
            </div>
          ) : handsFreeActive ? (
            <div className="flex items-center gap-2" role="status" aria-live="polite">
              <span className="relative flex h-2 w-2">
                <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-emerald-400/70" />
                <span className="relative inline-flex h-2 w-2 rounded-full bg-emerald-500" />
              </span>
              <span className="font-medium text-foreground/90">Hands-free is on</span>
              <button
                type="button"
                onClick={() => void handlePushToTalk()}
                className="rounded-full border border-border px-2.5 py-1 text-[11px] font-semibold text-foreground hover:bg-muted"
                aria-label="Stop hands-free conversation"
              >
                Stop
              </button>
            </div>
          ) : (
            <div className="flex items-center gap-2">
              <Switch
                id="hands-free-toggle"
                checked={localPrefs.handsFreeEnabled}
                onCheckedChange={(v) => updateLocal({ handsFreeEnabled: v })}
                aria-label="Hands-free conversation"
              />
              <Label htmlFor="hands-free-toggle" className="text-xs">
                Hands-free
              </Label>
            </div>
          )}
          {localPrefs.handsFreeEnabled && !handsFreeActive && (
            <p className="text-[11px]">Tap the mic once. I'll listen again after each reply.</p>
          )}
        </div>
      )}

      {/* Now-playing strip — visible only when sounds are active. */}
      <NowPlayingStrip />

      {crisisCard && (
        <div id="crisis-card" className="mt-3">
          <CrisisSupportCard onClose={() => setCrisisCard(false)} />
        </div>
      )}

      {/* Always in view above the tab bar, however long the page is: the microphone and its state. */}
      <div className={COMPANION_DOCK}>
        {/* Voice-replies status badge */}
        {(companionOn || handover || micReserved || micState === "listening" || transcribing) && (
          <div
            className="flex items-center justify-center gap-2 text-[11px] text-muted-foreground"
            role="status"
            aria-live="polite"
          >
            {micState === "listening" ? (
              <>
                <span className="relative flex h-2 w-2">
                  <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-rose-400/70" />
                  <span className="relative inline-flex h-2 w-2 rounded-full bg-rose-500" />
                </span>
                Listening…
              </>
            ) : transcribing ? (
              <>
                <Loader2 className="h-3 w-3 animate-spin" />
                Transcribing…
              </>
            ) : handover ? (
              handover
            ) : voiceStatus === "speaking" ? (
              <>
                <Volume2 className="h-3 w-3 text-primary animate-pulse" />
                Speaking…
              </>
            ) : voiceStatus === "failed" ? (
              <>
                <AlertCircle className="h-3 w-3 text-destructive" />
                {ttsBadgeLabel(voiceFailReason)}
              </>
            ) : localPrefs.voiceRepliesEnabled ? (
              <>
                <Volume2 className="h-3 w-3 text-primary" />
                Voice replies on
                {inQuietHours(localPrefs.quietHours) ? " — muted during quiet hours" : ""}
              </>
            ) : (
              <>
                <VolumeX className="h-3 w-3" />
                Voice replies off — replies appear in chat
              </>
            )}
            {micReserved && micState !== "listening" && !handsFreeActive && (
              <button
                type="button"
                onClick={() => {
                  micRelease();
                  toast.success("Microphone released.");
                }}
                className="underline underline-offset-2 hover:text-foreground"
                aria-label="Release microphone"
              >
                Mic ready · turn off
              </button>
            )}
          </div>
        )}

        {/* Composer */}
        <form onSubmit={handleSend} className="mt-1.5 flex items-end gap-2">
          {localPrefs.voiceInputEnabled && (
            <Button
              type="button"
              variant={realtimeActive || micState === "listening" ? "default" : "outline"}
              size="icon"
              className={cn(
                "h-11 w-11 shrink-0 transition",
                (realtimeActive || micState === "listening") &&
                  "bg-rose-500 text-white shadow-[0_0_0_4px_rgba(244,63,94,0.18)] hover:bg-rose-500",
              )}
              aria-label={
                micState === "listening"
                  ? "Stop recording and send"
                  : realtimeActive
                    ? "End voice conversation"
                    : "Start voice conversation"
              }
              aria-pressed={realtimeActive || micState === "listening"}
              disabled={sending || transcribing}
              onClick={handleMicClick}
              onPointerDown={handleMicPointerDown}
              onPointerUp={handleMicPointerUp}
              onPointerCancel={handleMicPointerUp}
            >
              {rt.status === "connecting" ? (
                <Loader2 className="h-5 w-5 animate-spin" />
              ) : (
                <Mic className="h-5 w-5" />
              )}
            </Button>
          )}
          <Input
            value={input}
            onChange={(e) => setInput(e.target.value)}
            placeholder="Type a message"
            disabled={sending}
            className="h-11"
            inputMode="text"
            autoComplete="off"
          />
          {sending ? (
            <Button
              type="button"
              size="icon"
              variant="secondary"
              className="h-11 w-11 shrink-0"
              aria-label="Stop"
              onClick={handleStop}
            >
              <Square className="h-4 w-4" />
            </Button>
          ) : (
            <Button
              type="submit"
              size="icon"
              className="h-11 w-11 shrink-0"
              aria-label="Send"
              disabled={!input.trim()}
            >
              <Send className="h-4 w-4" />
            </Button>
          )}
        </form>
      </div>
      {/* Always here: a message that could not be read or answered must not leave someone without help. */}
      <p className="mt-2 text-center text-xs text-muted-foreground">
        <Link to="/safety" hash="emergency" className="underline">
          In a crisis? Get help now
        </Link>
      </p>
      {realtimeActive && (
        <div className="mt-2 flex items-center justify-center gap-2">
          <button
            type="button"
            onClick={() => void cancelMicCapture()}
            className="inline-flex items-center gap-1 rounded-full border border-border bg-background px-3 py-1 text-[11px] font-medium text-muted-foreground hover:text-foreground"
          >
            <X className="h-3 w-3" />
            End
          </button>
          <span className="text-[11px] text-muted-foreground">
            {rt.status === "connecting"
              ? "Connecting…"
              : rt.status === "speaking"
                ? "Speaking…"
                : rt.status === "thinking"
                  ? "Thinking…"
                  : "Listening — speak naturally"}
          </span>
        </div>
      )}
      {rt.trial?.isTrial && (
        <div className="mt-2 flex items-center justify-center">
          {rt.trial.limitReached ? (
            <VoiceTrialUsedUp />
          ) : (
            <span className="rounded-full border border-border bg-card px-3 py-1 text-[10px] font-medium text-muted-foreground">
              Trial voice: {Math.ceil(rt.trial.remainingSeconds / 60)} of{" "}
              {Math.round(rt.trial.capSeconds / 60)} min left
            </span>
          )}
        </div>
      )}

      {/* Remote audio sink for the OpenAI Realtime peer connection. */}
      <audio ref={rt.remoteAudioRef} autoPlay playsInline className="hidden" />

      <BreathingOverlay open={breathingOpen} onClose={() => setBreathingOpen(false)} />

      <DebugHUD
        signedIn={signedIn}
        companionOn={companionOn}
        prefsLoaded={prefsQ.isSuccess || prefsQ.isError}
        micState={micState}
        voiceStatus={voiceStatus}
        orbState={orbState}
        greetShown={greetedRef.current}
        companionMode={localPrefs.companionMode ?? "normal"}
        onReset={handleHardReset}
      />
    </main>
  );
}

/** Trial voice cap reached. The upgrade link is website-only (not in the iPhone app). */
function VoiceTrialUsedUp() {
  if (useIsNativeApp()) {
    return (
      <span className="rounded-full border border-border bg-card px-3 py-1 text-[11px] font-medium text-muted-foreground">
        Voice minutes used up
      </span>
    );
  }
  return (
    <Link
      to="/paywall"
      className="rounded-full border border-primary/50 bg-primary/10 px-3 py-1 text-[11px] font-medium text-primary"
    >
      Trial voice minutes used up · Upgrade →
    </Link>
  );
}
