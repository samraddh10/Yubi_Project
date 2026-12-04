import { gapAfter, type TurnView } from "../normalize/text.ts";

/**
 * Negation scope. "Never share your OTP" is a warning; "share your OTP" is a request.
 * English puts the negator before the verb ("do not share", "we will never ask");
 * Hindi puts "mat"/"na"/"nahi" just before the verb ("OTP mat batana") or "nahi" just after it.
 */

const EN_NEGATORS = new Set([
  "not", "never", "dont", "doesnt", "didnt", "wont", "cant", "cannot", "shouldnt", "mustnt", "neednt",
  "wouldnt", "isnt", "arent", "nobody", "noone", "neither", "nor", "without", "nothing",
]);
const HI_NEGATORS = new Set(["mat", "na", "nahi"]);
/** "no" negates ("no one", "no need to share") unless it is an interjection ("No, please…", "no problem"). */
const NO_INTERJECTION_NEXT = new Set(["please", "sir", "madam", "maam", "ji", "problem", "worries", "issue", "thanks", "thank"]);
/** Words that end a negation's reach: "don't share your PIN and tell me your OTP" negates only "share". */
const SCOPE_BREAKS = new Set(["and", "then", "aur", "phir", "also"]);

function isNo(view: TurnView, j: number): boolean {
  if (view.tokens[j]!.w !== "no") return false;
  const next = view.tokens[j + 1];
  if (!next) return false;
  if (/[,!.?]/.test(gapAfter(view, j))) return false;
  return !NO_INTERJECTION_NEXT.has(next.w);
}

/** True when token j is an English negator ("not", "never", "no one"; not the interjection "No, please"). */
export function isNegator(view: TurnView, j: number): boolean {
  return EN_NEGATORS.has(view.tokens[j]!.w) || isNo(view, j);
}

/** True when an English negator governs token i: within `window` tokens before it, in its clause, with no "and"/"then" in between. */
export function negatedBefore(view: TurnView, i: number, window = 5): boolean {
  for (let j = i - 1; j >= 0 && j >= i - window; j--) {
    if (view.clause[j] !== view.clause[i]) return false;
    if (SCOPE_BREAKS.has(view.tokens[j]!.w)) return false;
    if (isNegator(view, j)) return true;
  }
  return false;
}

/** True when a Hindi negator governs the Hindi verb at token i: "mat"/"na"/"nahi" up to 2 tokens before, or "nahi" up to 2 after. */
export function hindiNegated(view: TurnView, i: number): boolean {
  for (let j = i - 1; j >= 0 && j >= i - 2; j--) {
    if (view.clause[j] !== view.clause[i]) break;
    if (HI_NEGATORS.has(view.tokens[j]!.w)) return true;
  }
  for (let j = i + 1; j < view.tokens.length && j <= i + 2; j++) {
    if (view.clause[j] !== view.clause[i]) break;
    if (view.tokens[j]!.w === "nahi") return true;
  }
  return false;
}

/** Either kind of negation. */
export function negated(view: TurnView, i: number, window = 5): boolean {
  return negatedBefore(view, i, window) || hindiNegated(view, i);
}
