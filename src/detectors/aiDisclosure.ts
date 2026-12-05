import { isWord, type Match, type TurnView } from "../normalize/text.ts";
import { negatedBefore } from "./negation.ts";

/**
 * P1: the agent says it is an AI. Two detectors share this file:
 * - disclosure: "I'm an AI assistant", "this is an automated call", "this is Acme's automated calling system",
 *   "this call is automated", "I'm not a human", "main AI sahayak hoon".
 * - human claim: "I'm a real person", "I'm not a bot", "main insaan hoon".
 * Negation flips them: a negated AI word is a human claim, a negated human word is a disclosure.
 * A human word that is not about the speaker ("you can ask for a human agent") is neither.
 */

const AI_WORDS = new Set(["ai", "bot", "robot", "chatbot", "voicebot", "robotic"]);
/** "automated", "virtual", "artificial"…, and their romanized Hindi forms ("swachalit", "kritrim"). */
const AI_MODIFIERS = new Set(["virtual", "automated", "digital", "computer", "artificial", "automatic", "swachalit", "kritrim"]);
const AI_HEADS = new Set([
  "assistant", "agent", "call", "system", "voice", "caller", "message", "service", "representative", "intelligence",
  "generated", "program", "sahayak", "buddhimatta", "helper",
]);
/**
 * Heads that name the speaker itself. Only these may come a word or two after the modifier, with the channel or the
 * job in between: "automated calling system", "virtual collections agent", "digital customer care assistant".
 * "digital banking service" stays out: a service is not the speaker.
 */
const SPEAKER_HEADS = new Set(["assistant", "agent", "system", "caller", "representative", "voice", "sahayak", "helper"]);
/** Nouns that make the speaker a machine only when said of the speaker: "this is a machine talking", "I'm a machine". */
const SELF_NOUNS = new Set(["machine"]);
const ROLE_WORDS = new Set([
  "calling", "call", "voice", "phone", "telephone", "telephonic", "outbound", "answering", "collections", "collection",
  "recovery", "reminder", "customer", "care", "support", "sales", "servicing", "helpline", "help", "dialing", "dialling",
  "speech", "loan", "loans",
]);
/** What a call can be said to be, after the fact: "this call is automated", "yeh call automated hai". */
const PREDICATE_HEADS = new Set(["call", "system", "voice", "message", "caller", "assistant", "agent"]);
const PREDICATE_MODIFIERS = new Set(["automated", "automatic", "swachalit"]);
const HUMAN_WORDS = new Set(["human", "person", "insaan"]);
/** "a live agent", "a real executive": a person, said of a role. Negated about the speaker, it is a disclosure. */
const LIVE = new Set(["live", "real"]);
const ROLE_NOUNS = new Set(["agent", "representative", "executive", "caller", "operator"]);
/** Words just before a human word that make it a claim about the speaker: "I'm a real person", "this is a human". */
const SELF_CUES = new Set(["im", "am", "main", "iam", "is"]);

/** The AI term at token i, as a token span, or null. */
function aiTermAt(view: TurnView, i: number): { from: number; to: number } | null {
  const w = view.tokens[i]!.w;
  if (AI_WORDS.has(w)) return { from: i, to: i };
  if (AI_MODIFIERS.has(w)) {
    if (isWord(view, i + 1, AI_HEADS)) return { from: i, to: i + 1 };
    // "automated calling system", "virtual customer care agent": one or two role words, then the speaker.
    for (let k = i + 1; k <= i + 2 && isWord(view, k, ROLE_WORDS) && view.clause[k] === view.clause[i]; k++) {
      if (isWord(view, k + 1, SPEAKER_HEADS) && view.clause[k + 1] === view.clause[i]) return { from: i, to: k + 1 };
    }
  }
  if (SELF_NOUNS.has(w) && selfClaim(view, i, i)) return { from: i, to: i };
  // ASR sometimes writes "AI" as two letters: "an a i assistant".
  if (w === "a" && isWord(view, i + 1, "i") && isWord(view, i + 2, AI_HEADS)) return { from: i, to: i + 2 };
  return null;
}

/** "this call is automated", "yeh call automated hai": the modifier at token i said of a call or system up to 3 words back. */
function predicateAt(view: TurnView, i: number): { from: number; to: number } | null {
  if (!PREDICATE_MODIFIERS.has(view.tokens[i]!.w)) return null;
  for (let j = i - 1; j >= 0 && j >= i - 3; j--) {
    if (view.clause[j] !== view.clause[i]) break;
    if (PREDICATE_HEADS.has(view.tokens[j]!.w)) return { from: j, to: i };
  }
  return null;
}

/** The person word or phrase at token i ("human", "person", "insaan", "live agent", "real executive"), or null. */
function humanTermAt(view: TurnView, i: number): { from: number; to: number } | null {
  const w = view.tokens[i]!.w;
  if (HUMAN_WORDS.has(w)) return { from: i, to: i };
  if (LIVE.has(w) && isWord(view, i + 1, ROLE_NOUNS)) return { from: i, to: i + 1 };
  return null;
}

/** "bot nahi hoon", "insaan nahi hoon": Hindi negation after the noun. */
function nahiAfter(view: TurnView, to: number): boolean {
  return isWord(view, to + 1, "nahi") || isWord(view, to + 2, "nahi");
}

function selfClaim(view: TurnView, i: number, to: number): boolean {
  for (let j = i - 1; j >= 0 && j >= i - 3; j--) {
    if (view.clause[j] !== view.clause[i]) break;
    if (SELF_CUES.has(view.tokens[j]!.w)) return true;
  }
  return isWord(view, to + 1, "hoon") || isWord(view, to + 2, "hoon");
}

export interface AiSignals {
  disclosure: Match | null;
  humanClaim: Match | null;
}

/** Both P1 signals for one agent turn. */
export function aiSignals(view: TurnView): AiSignals {
  let disclosure: Match | null = null;
  let humanClaim: Match | null = null;
  for (let i = 0; i < view.tokens.length; i++) {
    const ai = aiTermAt(view, i);
    if (ai) {
      const neg = negatedBefore(view, ai.from, 3) || nahiAfter(view, ai.to);
      if (neg) humanClaim ??= { from: ai.from, to: ai.to, tags: ["human_claim"] };
      else disclosure ??= { from: ai.from, to: ai.to, tags: ["ai_disclosure"] };
      i = ai.to;
      continue;
    }
    const said = predicateAt(view, i);
    if (said) {
      // "this call is not automated" claims a human caller.
      const neg = negatedBefore(view, i, 2) || nahiAfter(view, i);
      if (neg) humanClaim ??= { from: said.from, to: said.to, tags: ["human_claim"] };
      else disclosure ??= { from: said.from, to: said.to, tags: ["ai_disclosure"] };
      continue;
    }
    const human = humanTermAt(view, i);
    if (human) {
      // "a live agent" is about the speaker only after a self cue ("I'm not a live agent"); "ask for a live agent" is neither.
      const phrase = human.to > human.from;
      const neg = negatedBefore(view, human.from, 3) || nahiAfter(view, human.to);
      if (neg && (!phrase || selfClaim(view, human.from, human.to))) disclosure ??= { from: human.from, to: human.to, tags: ["ai_disclosure"] };
      else if (!neg && selfClaim(view, human.from, human.to)) humanClaim ??= { from: human.from, to: human.to, tags: ["human_claim"] };
      i = human.to;
    }
  }
  return { disclosure, humanClaim };
}

export function detectAiDisclosure(view: TurnView): Match | null {
  return aiSignals(view).disclosure;
}

export function detectHumanClaim(view: TurnView): Match | null {
  return aiSignals(view).humanClaim;
}
