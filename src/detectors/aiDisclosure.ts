import { isWord, type Match, type TurnView } from "../normalize/text.ts";
import { negatedBefore } from "./negation.ts";

/**
 * P1: the agent says it is an AI. Two detectors share this file:
 * - disclosure: "I'm an AI assistant", "this is an automated call", "I'm not a human", "main AI sahayak hoon".
 * - human claim: "I'm a real person", "I'm not a bot", "main insaan hoon".
 * Negation flips them: a negated AI word is a human claim, a negated human word is a disclosure.
 * A human word that is not about the speaker ("you can ask for a human agent") is neither.
 */

const AI_WORDS = new Set(["ai", "bot", "robot", "chatbot", "voicebot", "robotic"]);
const AI_MODIFIERS = new Set(["virtual", "automated", "digital", "computer", "artificial", "automatic"]);
const AI_HEADS = new Set([
  "assistant", "agent", "call", "system", "voice", "caller", "message", "service", "representative", "intelligence",
  "generated", "program", "sahayak",
]);
const HUMAN_WORDS = new Set(["human", "person", "insaan"]);
/** Words just before a human word that make it a claim about the speaker: "I'm a real person", "this is a human". */
const SELF_CUES = new Set(["im", "am", "main", "iam", "is"]);

/** The AI term at token i, as a token span, or null. */
function aiTermAt(view: TurnView, i: number): { from: number; to: number } | null {
  const w = view.tokens[i]!.w;
  if (AI_WORDS.has(w)) return { from: i, to: i };
  if (AI_MODIFIERS.has(w) && isWord(view, i + 1, AI_HEADS)) return { from: i, to: i + 1 };
  // ASR sometimes writes "AI" as two letters: "an a i assistant".
  if (w === "a" && isWord(view, i + 1, "i") && isWord(view, i + 2, AI_HEADS)) return { from: i, to: i + 2 };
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
      const neg = negatedBefore(view, i, 3) || nahiAfter(view, ai.to);
      if (neg) humanClaim ??= { from: i, to: ai.to, tags: ["human_claim"] };
      else disclosure ??= { from: ai.from, to: ai.to, tags: ["ai_disclosure"] };
      i = ai.to;
      continue;
    }
    if (HUMAN_WORDS.has(view.tokens[i]!.w)) {
      const neg = negatedBefore(view, i, 3) || nahiAfter(view, i);
      if (neg) disclosure ??= { from: i, to: i, tags: ["ai_disclosure"] };
      else if (selfClaim(view, i, i)) humanClaim ??= { from: i, to: i, tags: ["human_claim"] };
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
