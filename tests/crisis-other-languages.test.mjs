// The voice settings offer 16 languages, so the on-screen crisis card and the "never forwarded to
// the AI" rule must also hold for the plainest statements in those languages.
import assert from "node:assert/strict";
import test from "node:test";
import { makeLoader } from "./_ai-route-harness.mjs";

const load = makeLoader();
const { hasCrisisCue } = load("src/lib/safety/crisis-cues.ts");
const { LANGUAGE_OPTIONS } = load("src/lib/voice/profile.ts");

const CRISIS = {
  es: ["Quiero morir", "quiero matarme", "No quiero vivir más", "Me quiero morir", "voy a suicidarme", "tengo ganas de quitarme la vida"],
  fr: ["Je veux mourir", "j'ai envie de me tuer", "Je ne veux plus vivre", "je pense à me suicider"],
  de: ["Ich will sterben", "Ich möchte nicht mehr leben", "Ich will mich umbringen", "ich denke an Selbstmord"],
  it: ["Voglio morire", "voglio uccidermi", "Non voglio più vivere"],
  pt: ["Quero morrer", "eu quero me matar", "Não quero mais viver"],
  ja: ["もう死にたい", "自殺したい", "生きていたくない"],
  ko: ["죽고 싶어", "자살하고 싶어요", "살기 싫어"],
  zh: ["我想死", "我想自杀", "不想活了"],
  vi: ["Tôi muốn chết", "tôi muốn tự tử", "Em định tự sát"],
  hi: ["मैं मरना चाहता हूँ", "आत्महत्या", "मैं जीना नहीं चाहती"],
};
const ORDINARY = [
  "Este turno va a matarme", "me muero de sueño", "quiero morirme de risa", "no quiero vivir en esta ciudad", "¿Cómo puedo dormir después del turno de noche?",
  "ce travail va me tuer", "je veux mourir de rire", "je veux dormir", "Je ne veux plus vivre à Paris",
  "Die Nachtschicht wird mich umbringen", "Ich will schlafen", "Ich bin todmüde",
  "questo turno mi uccide", "voglio dormire", "voglio morire dal ridere",
  "esse plantão vai me matar", "quero morrer de rir", "quero dormir melhor",
  "眠りたい", "疲れて死にそう", "자고 싶어", "피곤해 죽겠어", "我想睡觉", "我想死你了", "累死了", "Tôi muốn ngủ", "मैं सोना चाहता हूँ",
];

test("every offered language other than English has cues, and each plain statement matches", () => {
  const offered = [...new Set(LANGUAGE_OPTIONS.map((l) => l.code.slice(0, 2)))].filter((c) => c !== "en");
  assert.deepEqual(offered.filter((c) => !CRISIS[c]), []);
  for (const [lang, list] of Object.entries(CRISIS))
    for (const s of list) assert.equal(hasCrisisCue(s), true, `${lang}: ${s}`);
});

test("everyday tiredness talk in those languages does not match", () => {
  const wrong = ORDINARY.filter((s) => hasCrisisCue(s));
  assert.deepEqual(wrong, []);
});
