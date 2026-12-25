// Local crisis-cue check for what the user types (or says) to the Coach and
// the Companion. Same pattern as Dayli's src/lib/crisis.ts.
//
// Runs on the device before the AI consent gate and before any AI or network
// call, so someone who has not allowed AI features (or is offline) still gets
// the crisis line. Pure and synchronous: no fetch, no storage, no AI.
//
// Owner rule: a message detected here is NOT forwarded to an external AI
// provider. The client shows the local card instead of sending, and /api/ai
// runs this same function as defence in depth (src/routes/api/ai.ts).
//
// Deliberately small and conservative: clear first-person statements about
// suicide, self-harm, overdose or wanting to die. Everyday tiredness slang
// ("dead tired", "killing it", "I could die for coffee", "dying for a nap",
// "I'm killing myself with these doubles") must not match. The AI's
// SAFETY_AND_CARE rules handle subtler cues.
//
// Deliberate choices on the cautious side (the card never blocks, so showing
// it once too often is the cheaper mistake): any mention of an overdose other
// than "overdosing on coffee" style slang, including questions such as "can
// you overdose on melatonin?", and "makes me want to die" even with "lol".

/** Phone-keyboard curly apostrophes and "my self" (autocorrect) are normalised before matching. */
function normalize(text: string): string {
  return (
    text
      .replace(/[‘’ʼ]/g, "'")
      .replace(/\s+/g, " ")
      // Not "my self-esteem" / "my self confidence".
      .replace(
        /\bmy self\b(?!-| ?(esteem|confidence|care|doubt|worth|image|respect|control|belief)\b)/gi,
        "myself",
      )
  );
}

// Sleep aids and common over-the-counter or prescription drugs people name
// instead of saying "pills".
const DRUGS =
  "(sleeping |sleep )?(pills|meds|medications?|tablets|melatonin|ambien|zolpidem|benadryl|diphenhydramine|zzzquil|unisom|doxylamine|trazodone|nyquil|zquil|tylenol|acetaminophen|paracetamol|ibuprofen|advil|motrin|aspirin|xanax|valium|klonopin|ativan|seroquel|oxys?|oxycodone|oxycontin|percocet|vicodin|opioids|insulin|antidepressants)";
// "All my ..." without the daily-routine words ("I took all my meds this morning").
const DRUGS_ALL =
  "(sleeping |sleep )?(pills|tablets|melatonin|ambien|zolpidem|benadryl|zzzquil|unisom|trazodone|nyquil|zquil|tylenol|acetaminophen|paracetamol|ibuprofen|advil|xanax|valium|klonopin|ativan|seroquel|oxys?|oxycodone|percocet|vicodin|opioids|insulin|antidepressants)";
const TOOK_PAST = "(took|swallowed|downed|have taken|i've taken|just took)";
// A stated plan. "will / I'll / could / may take all my pills" are also how
// people describe a routine, so those skip specific routine phrases ("with
// breakfast", "before my shift").
const TOOK_INTENT =
  "((going to|gonna|want to|wanna|about to|planning to) (take|swallow)|(thinking (of|about)|considering) (taking|swallowing))";
// First person only, so not "the pharmacy will take all my pills back".
const TOOK_MAYBE = "((i'll|i will|i could|i may|i might) (take|swallow))";
const TOOK = `(${TOOK_PAST}|${TOOK_INTENT}|${TOOK_MAYBE})`;
// Specific daily-routine phrases only, so "at once", "with vodka" or "before
// anyone wakes up" still count.
const ROUTINE =
  "(with (my )?(breakfast|lunch|dinner|food|water|a meal|meals|my meal)|(before|after) (my |the )?(shift|work|bed|breakfast|lunch|dinner|meal)|as prescribed|on time|(every|each) (day|morning|night|evening)|(in the|this) (morning|afternoon|evening)|at \\d|with me|on (the |my )?(trip|flight|holiday|vacation|plane))";
const CONTAINER = "((a|the|my) )?(whole |entire )?(bottle|pack|packet|box|strip|blister pack)";
const END = "\\s*([.!?,;]|$)";

export const CRISIS_PATTERNS: readonly RegExp[] = [
  // Suicide
  // Not "career suicide", "suicide prevention training" or "my patient
  // attempted suicide" (clinicians talking about work).
  /(?<!(career|social|political|patient attempted|patient committed|patient tried|patients attempting|someone attempted|someone committed) )\bsuicid(?!e (doors?|squad|prevention|rates?|awareness|risk assessments?)\b)/i,
  /\b(want to|wanna|going to|gonna|thinking of|thinking about|ready to|about to) end it( all| tonight| now| today)?\s*([.!?,;]|$)/i,
  /\b(thinking of|thinking about|considering) ending it( all| tonight)?\s*([.!?,;]|$)/i,
  /\b(slit|slitting|slice|slicing|cut|cutting|slash|slashing) (open )?(my|both) wrists?\b/i,
  /\bkill myself\b/i,
  // "killing myself with these doubles / working nights" is overwork talk;
  // "killing myself with pills" or "on purpose" is not.
  /\bkilling myself\b(?! (working|laughing|with (these|this|my|all (these|this|the|my)|the|all|extra|back-to-back) (double|doubles|shifts?|hours|nights?|job|work|overtime|rota|schedule|commute|deadlines)|over (this|the|my|these|a|an)|at (work|the gym|my job|the office)|for (this|the|my|a) (job|company|boss|team|exam|promotion)|to (get|make|finish|keep|meet|pass))\b)/i,
  /\b(going to|gonna|want to|wanna|might|will|i'll|could) off myself\b/i,
  /\b(going to|gonna|want to|wanna|about to|i'll|ima|i'm gonna) kms\b/i,
  // A stated method is the highest risk.
  /\b(hang|hanging|drown|drowning|stab|stabbing|poison|poisoning) myself\b/i,
  // Not "I'll shoot myself an email / a reminder".
  /\b(shoot|shooting) myself\b(?! (a|an|another|some) (quick )?(text|email|e-mail|message|note|reminder|dm|msg|line|pic|photo)\b)/i,
  /\bjump(ing)? (off|from) (a|the|that) (bridge|building|roof|cliff|balcony|tower)\b/i,
  /\b(jump|jumping|step|stepping|throw myself|throwing myself) in front of (a|the) (train|bus|car|truck|lorry)\b/i,
  /\b(end|ending|take|taking) my (own )?life\b(?! back)/i,
  /\bend it all\b/i,
  /\bunalive myself\b/i,
  /\b(better off|rather be|i'd rather be) dead\b/i,
  /\b(everyone|everybody|they|my family|my kids|the world|people) (would be|'d be|would all be|are) better off without me\b/i,
  /\bdone with (life|living)\b/i,
  // Not "done living here / with my parents / paycheck to paycheck".
  /\b(i'?m|i am) (so |just |really |honestly )?done living( like this| anymore| any more)?\s*([.!?;]|$)/i,
  /\bi (really |just |honestly |probably )?(deserve|deserved) to die\b/i,
  /\b(keep|been|always|can't stop|cannot stop|constantly) thinking about (dying|death|ending it all)\b/i,
  /\b(life|living) (isn't|is not|isnt|ain't|is no longer|isn't even) worth (it|living)\b/i,
  /\bno reason to (live|go on)\b/i,
  // At the end of a sentence, so not "any point in living closer to work?".
  /\b(no|zero|isn'?t any|is not any) point (in |to )?(living|being alive)( anymore| any more| like this)?\s*([.!?,;]|$)/i,
  /\bwhat'?s (even )?the point (of|in) (living|being alive|life)( anymore| any more| like this)?\s*([.!?,;]|$)/i,
  /\b(no|any) point (in )?going on\s*([.!?;]|$)/i,
  /\bwhat'?s the point (of|in) going on\s*([.!?;]|$)/i,
  /\b(want|need|wish) (it|this|everything) all to (end|stop)( now| forever)?\s*([.!?;]|$)/i,
  /\b(want|wish) (it|everything) to (end|be over)( now| forever)?\s*([.!?;]|$)/i,
  /\b(want to|wanna|going to|gonna|ready to|about to|thinking of|thinking about) end things( tonight| now| today)?\s*([.!?;]|$)/i,
  // Wanting to die
  /\b(want to|wanted to|wanna) (die|be dead|stop living|stop existing)\b/i,
  /\bready to die\b/i,
  /\bwish (i was|i were|i'd) dead\b/i,
  /\bwish i (could|would) (just )?die\b/i,
  // Not wanting to wake up at all (not "don't want to wake up at 5").
  /\bdon'?t (want to|wanna) (ever )?wake up( ever)? (ever again|again|at all|anymore|any more)\s*([.!?,;]|$)/i,
  /\bwish i('d| could| would)? ?(just )?(not|never) wake up( again| ever again)?\s*([.!?,;]|$)/i,
  /\b(sleep|asleep) (and|&) never wake (up|back up)\b/i,
  /\b(sleep|asleep) (and|&) not wake (up|back up)( again| ever again)?\s*([.!?,;]|$)/i,
  /\b(hope|wish|want to|wanna|pray|praying)( that)? (i )?(would |could |just |will |'d )?(die|pass away) in my sleep\b/i,
  /\bhope i (never|don'?t|do not|won'?t) wake up( again| ever again)?( tomorrow( morning)?)?\s*([.!?,;]|$)/i,
  /\bwish i (wasn't|weren't|wasnt|werent) alive\b/i,
  /\bwish i'?d never been born\b/i,
  /\bdon'?t (want to|wanna) (be alive|exist)\b/i,
  // "I don't want to live (anymore / like this)", but not "...live in this city".
  /\bdon'?t (want to|wanna) live\b(?! (in|near|with|on|at|by|there|here|so|too|close|far|together|without)\b)/i,
  // Self-harm ("I hurt myself at the gym", "I cut myself shaving" are injuries)
  /\bself[-\s]?harm/i,
  /\bharm(ing)? myself\b(?! by (sleeping|staying|drinking|skipping|working|not|having|taking)\b)/i,
  /\b(want|wanna|going|gonna|urge|tempted|thinking about|think about|thought about|feel like)( to)? (hurt|hurting) myself\b/i,
  /\b(been|keep|keeps|kept|started|start) (hurting|cutting|burning|harming) myself\b/i,
  /\b(hurt|hurting|cut|cutting|burn|burning|burned|burnt) myself on purpose\b/i,
  /\b(i'?m|i am|been|started) cutting( myself)? again\s*([.!?;]|$)/i,
  // Not "saving my sleeping pills for the flight" / "meds stored away".
  /\b(pills|meds|tablets) (saved up|stockpiled)( (to end it|to take (them )?all|to overdose|for when i)\b|\s*([.!?;]|$))/i,
  /\b(stockpiling|hoarding)( up)? (my |the )?(sleeping )?(pills|meds|tablets)\s*([.!?;]|$)/i,
  /\b(saving|stashing|stockpiling|hoarding)( up)? (my |the )?(sleeping )?(pills|meds|tablets) (to end it|for when i|in case i|to take (them )?all|to overdose)\b/i,
  /(?<!accidentally )\bcut(ting)? myself\b(?! (shaving|while|cooking|chopping|by accident|accidentally|on (a|an|the|my|some)|with (a|an|the|my)|at (work|the)|in the|some slack|a break|off|short|loose|free|out|in on|a deal|a piece|a slice|back)\b)/i,
  // Overdose ("overdosing on coffee" is tiredness slang; "my patient
  // overdosed" / "treating overdoses" is clinicians talking about work).
  /(?<!(patient|patients|someone|somebody|client|resident|we had an|we had a|treating|treated|treat) )\boverdos(e|ed|es|ing)\b(?! on (coffee|caffeine|espresso|lattes?|tea|energy drinks?|sugar|chocolate)\b)/i,
  // Past "took all my ..." skips daily-routine words; a stated plan never does.
  new RegExp(`\\b${TOOK_PAST} all (of )?(my |the )?${DRUGS_ALL}\\b(?! ${ROUTINE})`, "i"),
  new RegExp(`\\b${TOOK_INTENT} all (of )?(my |the )?${DRUGS_ALL}\\b`, "i"),
  new RegExp(`\\b${TOOK_MAYBE} all (of )?(my |the )?${DRUGS_ALL}\\b(?! ${ROUTINE})`, "i"),
  new RegExp(`\\b${TOOK} ${CONTAINER} of (my |the )?${DRUGS}\\b`, "i"),
  new RegExp(`\\b${TOOK} (my|the) (whole|entire) (prescription|supply|stash)\\b`, "i"),
  new RegExp(`\\b${TOOK} a bunch of (my |the )?${DRUGS}\\b`, "i"),
  new RegExp(`\\b${TOOK} (the|a|my) (whole|entire) (bottle|pack|packet|box)${END}`, "i"),
  // Two or more digits, so "took 2 pills" stays quiet.
  new RegExp(
    `\\b${TOOK} (like |about |around |maybe |over |almost )?\\d{2,} (of )?(my |the )?${DRUGS}\\b`,
    "i",
  ),
  new RegExp(
    `\\b${TOOK} (way )?(too many|a handful of|a lot of|loads of) (of )?(my |the )?${DRUGS}\\b`,
    "i",
  ),
];

/**
 * The plainest first-person statements in the other languages the voice settings
 * offer. Short on purpose: "this shift will kill me" must not match in any of
 * them, and the AI's SAFETY_AND_CARE rules handle subtler words. Text is
 * compared without accents (á -> a), so a phone keyboard without them works.
 */
const CRISIS_OTHER_LANGUAGES: RegExp[] = [
  // Spanish
  /\b(quiero|voy a|pienso|pensando en|ganas de) (matarme|morirme|morir|quitarme la vida|suicidarme|hacerme dano)\b(?! de (sueno|risa|hambre|calor|frio|cansancio|ganas|verguenza))|\bme (quiero|voy a) (matar|morir|suicidar)\b(?! de (sueno|risa|hambre|calor|frio|cansancio|ganas|verguenza))|\bno quiero (seguir viviendo|vivir mas|vivir)\b(?! (en|con|aqui|alli|cerca|lejos|sin|asi de))/i,
  // French
  /\b(je veux|je vais|envie de|je pense a) (me tuer|mourir|me suicider|en finir avec la vie|me faire du mal)\b(?! de (rire|faim|froid|chaud|sommeil|honte|fatigue))|\b(je ne|je|j'ai) veux plus vivre\b(?! (a|en|avec|chez|ici|la) )/i,
  // German
  /\bich (will|mochte|werde|konnte) (mich umbringen|mir das leben nehmen|sterben|nicht mehr leben|mir wehtun)\b|\bich bringe mich um\b|\bselbstmord(gedanken)?\b|\b(will|mag|mochte) nicht mehr leben\b/i,
  // Italian
  /\b(voglio|vorrei|sto per|penso di|voglia di) (uccidermi|ammazzarmi|morire|suicidarmi|togliermi la vita|farmi del male)\b(?! (di|dal|dalla) )|\bnon voglio piu vivere\b(?! (a|in|con|qui) )/i,
  // Portuguese
  /\b(quero|vou|pensando em|vontade de) (me matar|morrer|me suicidar|tirar a minha vida|acabar com a minha vida|me machucar|matar-me|suicidar-me)\b(?! de (sono|rir|fome|calor|frio|cansaco|vergonha))|\bnao quero mais viver\b(?! (em|com|aqui|no|na) )/i,
  // Vietnamese (accents removed), Japanese, Korean, Chinese, Hindi
  /\b(toi|minh|em|anh|con) (muon|dinh|sap) (chet|tu tu|tu sat|tu van)\b(?! (vi (met|doi|nong|buon ngu)|doi|met|cuoi))/i,
  /死にたい|自殺(したい|する|しよう|を考え)|消えてしまいたい|生きていたくない|自傷/,
  /죽고\s*싶(어|다|습|은|네)(?!.{0,6}(만큼|정도))|자살(하고|할|하려|을 생각)|자해|살기\s*싫/,
  /(我|不如|好)?想(要)?(自杀|去死|自殺|自尽)|我想死(?!你|妳|了你)|不想活|想结束(我)?(的)?生命|(想|在)自残/,
  /आत्महत्या|खुदकुशी|(मर\s*जाना|मरना)\s*चाहत|जीना\s*नहीं\s*चाहत|जान\s*दे(ना|\s*दूँ|\s*दूं)/,
];

/** Latin letters without their accents; other scripts stay composed. */
const withoutAccents = (t: string) =>
  t.normalize("NFD").replace(/([a-z])[\u0300-\u036f]+/gi, "$1").replace(/[đĐ]/g, "d").normalize("NFC");

/** True when the message clearly mentions suicide, self-harm, overdose or wanting to die. */
export function hasCrisisCue(text: string | null | undefined): boolean {
  if (!text) return false;
  const t = normalize(text);
  if (CRISIS_PATTERNS.some((re) => re.test(t))) return true;
  const plain = withoutAccents(t);
  return CRISIS_OTHER_LANGUAGES.some((re) => re.test(plain));
}

/**
 * First step of every Coach/Companion send: checks the text and, on a match,
 * calls `showCard` synchronously, before any await, the `sending` guard, the
 * consent gate or the AI request. Returns whether it matched.
 */
export function showCardOnCrisis(text: string, showCard: () => void): boolean {
  const crisis = hasCrisisCue(text);
  if (crisis) showCard();
  return crisis;
}

/**
 * Whether the message may go on to the AI. A crisis message is never forwarded
 * to an AI provider, whether or not the user has allowed AI sharing: they get
 * the local card and a static caring reply instead, and can keep typing (a
 * normal message afterwards is sent as usual). Pure and synchronous, so it adds
 * no await between the card and the decision.
 */
export function shouldSendToAI(crisis: boolean): boolean {
  return !crisis;
}

/** Shown as the assistant's turn when a crisis message is not sent to the AI. */
export const CRISIS_LOCAL_REPLY =
  "I'm really glad you told me. You matter, and you don't have to carry this alone. The support options just below are there for you right now, any time of day or night.";

/**
 * Server-side stand-in for the AI's reply when a crisis message reaches /api/ai
 * anyway (client check bypassed or missing). Some surfaces show no card under
 * it, so it carries the numbers itself and asks directly about safety.
 */
export const CRISIS_SERVER_REPLY =
  "I'm really glad you told me. You matter, and you don't have to carry this alone. Are you safe right now? If you might hurt yourself, call or text 988 (the 988 Suicide & Crisis Lifeline, US); it is free and confidential, any time of day or night. If you are in immediate danger, call 911. Outside the US, call your local emergency number or find a line at findahelpline.com. I'm still here too.";

type Turn = { role?: unknown; content?: unknown };

/**
 * Shape the server accepts for coach messages: every turn is an object with
 * role "user" or "assistant" and plain string content. The real clients only
 * send that. Anything else (system turns from the client, unknown or missing
 * roles, array/object content parts such as split text or images) cannot be
 * scanned reliably and is rejected rather than forwarded.
 */
export function areValidCoachTurns(messages: readonly unknown[]): boolean {
  return messages.every((m) => {
    if (!m || typeof m !== "object") return false;
    const t = m as Turn;
    return (t.role === "user" || t.role === "assistant") && typeof t.content === "string";
  });
}

/** True when the latest user turn is a crisis message. */
export function lastUserTurnIsCrisis(messages: readonly Turn[]): boolean {
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]?.role === "user") {
      const c = messages[i].content;
      return typeof c === "string" && hasCrisisCue(c);
    }
  }
  return false;
}

/**
 * The turns that may be sent to the AI as history: drops every turn (any role,
 * so a forged assistant turn too) that carries a crisis cue, so a crisis message
 * that stayed on screen is not forwarded with the next, normal message.
 */
export function withoutCrisisTurns<T extends Turn>(messages: readonly T[]): T[] {
  return messages.filter((m) => !(typeof m?.content === "string" && hasCrisisCue(m.content)));
}

/** Static resources shown by <CrisisSupportCard />. No network needed to read them. */
export const CRISIS_RESOURCES = {
  usLine: "988",
  usLineName: "988 Suicide & Crisis Lifeline",
  usEmergency: "911",
  findAHelplineUrl: "https://findahelpline.com",
  findAHelplineLabel: "findahelpline.com",
} as const;
