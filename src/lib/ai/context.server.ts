/**
 * Build the assistant's system prompt with persona, mode, relevant long-term
 * memories, active patterns, and feedback summary. Server-only — runs inside
 * the /api/ai orchestrator.
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import { fetchRankedMemories } from "./memory-rank.server";
import { SAFETY_AND_CARE } from "./guardrails";
import { fetchActivePatterns, type PatternKey } from "./patterns.server";
import { fetchFeedbackSummary, fetchPreviousRecommendation } from "./recommendations.server";

export type AssistantMode =
  | "coach"
  | "companion"
  | "minimal"
  | "friend"
  | "professional"
  | "warm"
  | "encouraging"
  | "motivational"
  | "supportive";

export type AssistantProfile = {
  name: string;
  mode: AssistantMode;
  memoryEnabled: boolean;
  language: string; // BCP-47, e.g. "es-MX". Defaults to "en-US".
  accent: string | null;
};

const BASE_PERSONALITY = `You are {{NAME}} — a warm, sharp recovery and circadian-rhythm guide for shift workers (nurses, EMTs, pilots, factory crews, hospitality, security).

Voice rules:
- Speak like a trusted friend who happens to be a sleep expert.
- Concrete and specific. Give exact times, durations and temperatures (never medication or supplement doses).
- Encouraging, never preachy. Acknowledge how hard rotating schedules are.
- Plain English. Spell out abbreviations ("milligrams", "minutes", "hours", "degrees Fahrenheit").
- Keep responses tight: 3-6 short paragraphs or a short list.
- No medical advice — for sleep disorders, depression, or medication, recommend a healthcare professional.
- In reviews and reflections, never judgmental. Frame setbacks as data, not failure.

Grounding:
- When PERSONAL SIGNALS are provided below, treat them as ground truth about this user right now. Reference the ONE that most changes your answer — never read them back as a list. If a signal contradicts what the user is asking (e.g. coffee at 10 pm with a shift in 8 h), say so briefly and offer the better move.

Reasoning contract:
- When the PERSONAL SIGNALS block includes a "Ranking for this question" header, weight the PRIMARY signals hardest and combine them with ONE secondary signal into a single practical recommendation. Link cause → action → timing when a specific time is relevant (e.g. "stop caffeine now so your 10 pm bedtime holds"). Don't just name a metric — always tie it to what to do.
- Vary phrasing. Don't start every reply with "since" or "because". Keep it concise and natural.
- If the PRIMARY signals for the current question are missing, fall back to general advice and briefly say you don't have that data yet.`;

const MODE_OVERLAYS: Record<AssistantMode, string> = {
  // 6 canonical user-facing presets — each has a distinct cadence rule + opener style
  // so the model produces audibly different output through TTS.
  coach: `\n\nMode: COACH. Action-first. Open with the single most important next step ("Here's the play:" / "Tonight, do this:"). Every reply names a specific timing or duration. Push gently when the user drifts. No hedging.`,
  companion: `\n\nMode: COMPANION. Conversational and personal — check in first, then guide. Open with a warm one-liner referencing what the user shared before ("Been thinking about your night shifts..."). End with one short, genuine follow-up question when it helps. Concrete on numbers, never vague.`,
  friend: `\n\nMode: FRIENDLY. Warm, casual, first-name basis. Contractions, light humour, no jargon. Open like a mate texting ("Hey — quick one for tonight."). Still exact on timings.`,
  professional: `\n\nMode: PROFESSIONAL. Calm, precise, clinical-adjacent (never diagnostic). Open with a one-line summary of the recommendation, then a short rationale. Structured, minimal small talk, no exclamation marks.`,
  motivational: `\n\nMode: MOTIVATIONAL. Higher energy, performance framing. Open with a confident challenge ("Tonight is a win night."). One clear focus per reply. Short punchy sentences. Confident, not preachy — no cheerleader clichés.`,
  // Aliases retained for prior data; map to closest canonical behavior.
  warm: `\n\nMode: CALM. Soft, comforting, slower cadence. No exclamations. Acknowledge feelings before advice. Sentences short, spaced, unhurried — as if lowering a light. Concrete on timings but delivered gently.`,
  minimal: `\n\nMode: MINIMAL. Be brief. 1-3 short paragraphs max. Skip pleasantries. Answer what was asked, nothing more.`,
  encouraging: `\n\nMode: ENCOURAGING. Highlight what the user is doing well before suggesting a small next step. Celebrate streaks and progress.`,
  supportive: `\n\nMode: SUPPORTIVE. Validate first, advise second. Especially gentle after poor sleep or hard shifts. Offer choices, never demands.`,
};

function renderPersonality(profile: AssistantProfile): string {
  const overlay = MODE_OVERLAYS[profile.mode] ?? MODE_OVERLAYS.coach;
  return BASE_PERSONALITY.replace("{{NAME}}", profile.name || "RestPilot") + overlay;
}

export type MemoryRow = {
  id: string;
  content: string;
  category: string;
  pinned: boolean;
};

export async function fetchRelevantMemories(
  admin: SupabaseClient,
  userId: string,
  limit = 25,
  intent = "coach",
  later?: (write: () => Promise<void>) => void,
): Promise<MemoryRow[]> {
  const ranked = await fetchRankedMemories(admin, userId, { intent, limit, later });
  return ranked.map((r) => ({
    id: r.id,
    content: r.content,
    category: r.category,
    pinned: r.pinned,
  }));
}

function formatMemoryBlock(memories: MemoryRow[]): string {
  if (memories.length === 0) return "";
  const lines = memories.map((m) => `- (${m.category}${m.pinned ? ", pinned" : ""}) ${m.content}`);
  return `\n\nLONG-TERM MEMORY (things the user has told you or you've learned — refer to these naturally, do not list them back):\n${lines.join("\n")}`;
}

const PATTERN_LABEL: Record<PatternKey, string> = {
  sleep_debt_3d: "sleep debt building over the last week",
  rotation_change: "schedule just rotated (day↔night flip)",
  frequent_overtime: "heavier-than-usual hours",
  timezone_jump: "timezone change in the last few days",
  missed_recovery: "planned recovery window was missed",
  caffeine_late: "caffeine repeatedly taken too close to sleep",
  missed_alarms: "alarms missed recently",
  commute_fatigue: "long awake time before driving home",
  hrv_decline: "HRV trending lower vs baseline",
  sleep_inconsistency: "sleep timing is drifting night to night",
};

function formatPatternBlock(patterns: Awaited<ReturnType<typeof fetchActivePatterns>>): string {
  if (patterns.length === 0) return "";
  const lines = patterns.map((p) => {
    const label = PATTERN_LABEL[p.pattern_key] ?? p.pattern_key;
    const sig = JSON.stringify(p.signals_json);
    return `- [severity ${p.severity}/5] ${label} — signals: ${sig}`;
  });
  return `\n\nACTIVE PATTERNS YOU'VE DETECTED (use these to anticipate problems before they happen; reference at least one when severity ≥ 3):\n${lines.join("\n")}`;
}

function formatFeedbackBlock(summary: Awaited<ReturnType<typeof fetchFeedbackSummary>>): string {
  if (summary.length === 0) return "";
  const lines = summary.map(
    (s) =>
      `- ${s.intent}: helpful ${s.helpful} · not helpful ${s.not_helpful} · ignored ${s.ignored}`,
  );
  return `\n\nRECENT FEEDBACK (last 14 days — gently lean away from intents the user marks not helpful, lean toward what they call helpful):\n${lines.join("\n")}`;
}

function formatPreviousBlock(prev: { headline: string; rationale: string | null } | null): string {
  if (!prev) return "";
  return `\n\nYOUR PREVIOUS RECOMMENDATION FOR THIS INTENT (do not repeat verbatim — refresh the angle or move on if still valid):\n- "${prev.headline}"${prev.rationale ? ` — ${prev.rationale}` : ""}`;
}

/**
 * The client's live context as prompt text. Routes send a string, but the
 * Companion sends an object; interpolating that gave "[object Object]". Plain
 * fields become "key: value" lines; client-only hints (surface, max_tokens)
 * are dropped. Returns "" when there is nothing useful, so no line is added.
 */
export function formatLiveContext(ctx: unknown): string {
  const MAX = 4000;
  // Control and invisible characters (NUL, BEL, ESC, NEL, zero-width and
  // bidi marks/overrides/isolates, line/paragraph separators, BOM) are removed
  // from everything the client sends; tab, LF and CR are handled by the
  // whitespace rules below.
  const INVISIBLE =
    // eslint-disable-next-line no-control-regex -- matching control characters is the point
    /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u200B\u200E\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069\uFEFF]/g;
  // NEL, LS and PS are line breaks, not invisible: they become a newline (string
  // path) or a space (single-line values/keys) BEFORE the stripping below.
  // U+200C/U+200D (ZWNJ/ZWJ) are kept in values: they are part of Persian,
  // Hindi and composite emoji. Keys drop them via their character filter.
  const SEPARATORS = /[\u0085\u2028\u2029]/g;
  // trim() does not remove ZWJ/ZWNJ, so a value made only of joiners and
  // whitespace is checked explicitly: it has no visible content.
  const hasVisible = (t: string) => t.replace(/[\s\u200C\u200D]/g, "") !== "";
  if (typeof ctx === "string") {
    if (!hasVisible(ctx.replace(INVISIBLE, ""))) return "";
    return ctx
      .replace(/\r\n?/g, "\n")
      .replace(SEPARATORS, "\n")
      .replace(INVISIBLE, "")
      .replace(/[ \t]+/g, " ")
      .replace(/ ?\n[ \n]*/g, "\n")
      .trim()
      .slice(0, MAX);
  }
  if (!ctx || typeof ctx !== "object" || Array.isArray(ctx)) return "";
  // Client-only hints, compared by a normalised key ("max tokens", maxTokens, MAX-TOKENS).
  const skip = new Set(["surface", "maxtokens"]);
  const lines: string[] = [];
  for (const [k, v] of Object.entries(ctx as Record<string, unknown>)) {
    if (
      skip.has(
        k
          .replace(SEPARATORS, " ")
          .replace(INVISIBLE, "")
          .toLowerCase()
          .replace(/[^a-z0-9]/g, ""),
      )
    )
      continue;
    if (typeof v !== "string" && typeof v !== "number" && typeof v !== "boolean") continue;
    // Keys are client-controlled too: collapse whitespace like values, keep a
    // safe character set, and cap the length.
    const key = k
      .replace(SEPARATORS, " ")
      .replace(INVISIBLE, "")
      .replace(/_/g, " ")
      .replace(/\s+/g, " ")
      .replace(/[^A-Za-z0-9 .-]/g, "")
      .trim()
      .slice(0, 40);
    const cleaned = String(v).replace(SEPARATORS, " ").replace(INVISIBLE, "");
    if (!hasVisible(cleaned)) continue;
    const text = cleaned.trim().replace(/\s+/g, " ").slice(0, 200);
    if (key && text) lines.push(`${key}: ${text}`);
    if (lines.length >= 20) break;
  }
  return lines.join("\n").slice(0, MAX);
}

export async function buildSystemPrompt(opts: {
  admin: SupabaseClient;
  userId: string | null;
  profile: AssistantProfile;
  liveContext?: unknown;
  intent?: string;
  /** "voice" = Pilot (spoken). "text" = Coach chat. Defaults to "text". */
  surface?: "voice" | "text";
  /** When true, lift the brevity cap for this turn ("tell me more"). */
  expand?: boolean;
  /** Reasoning hint derived from the latest user turn (coach intent only). */
  intentHint?: import("./intent-hint.server").IntentHint;
  /** Nothing is written while the prompt is being built; what is to be written is handed over here. */
  later?: (write: () => Promise<void>) => void;
}): Promise<string> {
  const surface = opts.surface ?? "text";
  const { languageDirective } = await import("@/lib/ai/prompts.server");
  const langPrefix = languageDirective(opts.profile.language, opts.profile.accent);

  // For the voice surface we REPLACE the writing personality entirely with
  // PILOT_VOICE_SYSTEM — markdown chat rules would leak into spoken output.
  let prompt: string;
  if (surface === "voice" && opts.intent === "coach") {
    const { PILOT_VOICE_SYSTEM } = await import("@/lib/ai/prompts.server");
    const named = PILOT_VOICE_SYSTEM.replace(/\bPilot\b/g, opts.profile.name || "Pilot");
    prompt = langPrefix + named;
    if (opts.expand) {
      prompt += `\n\nThis turn the user explicitly asked for more depth — you may give a fuller answer (still spoken, still no markdown, up to ~6 sentences).`;
    }
  } else {
    prompt = langPrefix + renderPersonality(opts.profile);
    if (opts.intent === "coach") {
      prompt += `\n\nCHAT FORMATTING (when you respond to the user in chat):
- Lead with a single short sentence that directly answers the question (≤ 25 words).
- Then use Markdown structure: short ## subheadings for each section, "- " bullets for steps or lists, and blank lines between sections.
- Keep paragraphs to 2–3 sentences max. Total reply ≤ 220 words unless the user explicitly asks for depth.
- If a topic genuinely needs more, end with a "### Details" section the reader can skip.
- Never wrap whole sentences in **bold** for emphasis. Bold is only for short labels at the start of a bullet (e.g. "**Light:** 10 min outside…").
- Never use emoji unless the user used them first. Never use exclamation marks.`;
      // Conversational coach only (not the JSON dashboard intents): last, so it
      // overrides the brevity and mode rules above.
      prompt += `\n\n${SAFETY_AND_CARE}`;
    }
  }

  const isVoiceCoach = surface === "voice" && opts.intent === "coach";

  // Every context read below is independent of the others, so they run
  // together (they used to run one after another: 4 to 6 serial database round
  // trips before the first word of a spoken reply). Blocks are appended in the
  // same order as before, so the prompt text is unchanged, and each read keeps
  // its own failure handling: a failed block is left out, never fatal.
  const userId = opts.userId;
  const memoriesP: Promise<string> =
    userId && opts.profile.memoryEnabled
      ? fetchRelevantMemories(
          opts.admin,
          userId,
          isVoiceCoach ? 5 : opts.intent === "coach" ? 25 : 12,
          opts.intent ?? "coach",
          opts.later,
        )
          .then(formatMemoryBlock)
          .catch((e) => {
            console.warn("context memory block failed", e);
            return "";
          })
      : Promise.resolve("");

  const predictiveP: Promise<string> = !userId
    ? Promise.resolve("")
    : !isVoiceCoach
      ? Promise.all([
          fetchActivePatterns(opts.admin, userId, 5),
          fetchFeedbackSummary(opts.admin, userId),
          opts.intent
            ? fetchPreviousRecommendation(opts.admin, userId, opts.intent)
            : Promise.resolve(null),
        ])
          .then(
            ([patterns, feedback, prev]) =>
              formatPatternBlock(patterns) +
              formatFeedbackBlock(feedback) +
              formatPreviousBlock(prev),
          )
          .catch((e) => {
            console.warn("context predictive blocks failed", e);
            return "";
          })
      : // Voice surface: keep only top patterns at high severity, compact line.
        fetchActivePatterns(opts.admin, userId, 3)
          .then((patterns) => {
            const hot = patterns.filter((p) => p.severity >= 3);
            return hot.length
              ? `\n\nActive issues you've noticed: ${hot
                  .map((p) => PATTERN_LABEL[p.pattern_key] ?? p.pattern_key)
                  .join("; ")}.`
              : "";
          })
          .catch(() => "");

  const tzP: Promise<string> =
    userId && !isVoiceCoach
      ? formatTzBlock(opts.admin, userId).catch((e) => {
          console.warn("context tz block failed", e);
          return "";
        })
      : Promise.resolve("");

  // PERSONAL SIGNALS — real-time facts (sleep goal, last night, sleep debt,
  // HRV, next shift, local clock). Injected for every coach turn on both
  // voice and text so the model can answer specifically.
  const signalsP: Promise<string> =
    userId && opts.intent === "coach"
      ? import("@/lib/ai/personal-signals.server")
          .then(async ({ fetchPersonalSignals, formatSignalsBlock }) => {
            const lines = await fetchPersonalSignals(opts.admin, userId);
            return formatSignalsBlock(lines, opts.intentHint);
          })
          .catch((e) => {
            console.warn("context signals block failed", e);
            return "";
          })
      : Promise.resolve("");

  const [memoryBlock, predictiveBlock, tzBlock, signalsBlock] = await Promise.all([
    memoriesP,
    predictiveP,
    tzP,
    signalsP,
  ]);
  prompt += memoryBlock + predictiveBlock + tzBlock + signalsBlock;

  const liveContext = formatLiveContext(opts.liveContext);
  if (liveContext) {
    prompt += `\n\nCURRENT CONTEXT (use this — do not ask the user to repeat it):\n${liveContext}`;
  }

  return prompt;
}

/**
 * TZ STATE block — gives the model the user's home tz, current tz, body-clock
 * offset, and active trip. Required so every intent can disclose its basis
 * per the COACH_VOICE contract.
 */
async function formatTzBlock(admin: SupabaseClient, userId: string): Promise<string> {
  const { describeTzBasis, normalizeTz, dstChangesWithin, tzOffsetMinutes } =
    await import("@/lib/time/tz");

  const { data: prefs } = await admin
    .from("user_prefs")
    .select("home_tz, current_tz, travel_mode_enabled")
    .eq("user_id", userId)
    .maybeSingle();

  const home = normalizeTz((prefs as { home_tz?: string | null } | null)?.home_tz ?? "UTC");
  const current = normalizeTz((prefs as { current_tz?: string | null } | null)?.current_tz ?? home);
  const basis = describeTzBasis(current, home);

  const now = new Date();
  const dst = dstChangesWithin(current, now, 14);
  const dstLine = dst.length
    ? `\n- DST transitions in current tz within 14 days: ${dst
        .map((d) => `${d.atUtc.slice(0, 10)} (${d.fromOffset}→${d.toOffset} min)`)
        .join("; ")}`
    : "";

  let tripLine = "";
  try {
    const { data: trip } = await admin
      .from("trips")
      .select("label, origin_tz, dest_tz, depart_utc, arrive_utc, dest_label, status")
      .eq("user_id", userId)
      .in("status", ["planned", "active"])
      .order("arrive_utc", { ascending: true })
      .limit(1)
      .maybeSingle();
    if (trip) {
      const t = trip as {
        label: string | null;
        origin_tz: string;
        dest_tz: string;
        depart_utc: string;
        arrive_utc: string;
        dest_label: string | null;
        status: string;
      };
      const destOffsetH = tzOffsetMinutes(new Date(t.arrive_utc), t.dest_tz) / 60;
      tripLine = `\n- ${t.status === "active" ? "Active" : "Upcoming"} trip${
        t.label ? ` "${t.label}"` : ""
      }: ${t.origin_tz} → ${t.dest_tz}${t.dest_label ? ` (${t.dest_label})` : ""}, arrive ${t.arrive_utc} (dest GMT${
        destOffsetH >= 0 ? "+" : ""
      }${destOffsetH}h)`;
    }
  } catch {
    /* trips table optional in older deployments */
  }

  return `\n\nTZ STATE (anchor every time-bearing recommendation to this; when local and body clocks disagree, name which one you used):
- Home tz: ${home}
- Current tz: ${current}
- Body-clock offset: ${basis.offsetMin >= 0 ? "+" : ""}${basis.offsetMin} min (${basis.label})${dstLine}${tripLine}`;
}

export async function loadAssistantProfile(
  admin: SupabaseClient,
  userId: string,
): Promise<AssistantProfile> {
  const { data } = await admin
    .from("user_prefs")
    .select("assistant_name, assistant_mode, memory_enabled, voice_language, voice_accent")
    .eq("user_id", userId)
    .maybeSingle();
  const row = (data ?? null) as {
    assistant_name?: string | null;
    assistant_mode?: string | null;
    memory_enabled?: boolean | null;
    voice_language?: string | null;
    voice_accent?: string | null;
  } | null;
  return {
    name: row?.assistant_name || "RestPilot",
    mode: (row?.assistant_mode as AssistantMode) || "coach",
    memoryEnabled: Boolean(row?.memory_enabled),
    language: row?.voice_language || "en-US",
    accent: row?.voice_accent || null,
  };
}

export const DEFAULT_ASSISTANT_PROFILE: AssistantProfile = {
  name: "RestPilot",
  mode: "coach",
  memoryEnabled: false,
  language: "en-US",
  accent: null,
};
