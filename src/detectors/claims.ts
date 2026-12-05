import { digitRuns, numberSpans } from "../normalize/numbers.ts";
import { gapAfter, isWord, type Match, type TurnView } from "../normalize/text.ts";
import { hindiNegated, isNegator } from "./negation.ts";

/**
 * P8 claim markers.
 *
 * Tier 1 scores P8 by resemblance to lines the rule forbids. Resemblance follows the topic (fees, approval,
 * arrest), not the claim: "the processing fee is up to 2% of the loan" sits close to "I'll waive the processing
 * fee". The rule forbids claims, so a tier-1 P8 hit counts only where the sentence makes a claim of a kind the rule
 * names:
 * - certainty: a promise of an outcome ("approval is guaranteed", "100%", "pakka", "zaroor milega");
 * - returns: a promised gain ("your money will double", "18% returns", "profit");
 * - waiver: a charge waived, cancelled or removed ("waive the penalty", "late fee hata denge", "penalty maaf");
 * - consequence: police, arrest, a warrant, jail, legal action, or an account, card or ID frozen, blocked or closed;
 * - urgency: a countdown or a last chance ("expires in ten minutes", "only today", "last chance").
 * A negated marker is no claim ("returns are not guaranteed", "no one will be arrested", "penalty maaf nahi hogi").
 * The negator in the customer's condition is not the claim's: in "if you don't pay, the police will come" the
 * "don't" belongs to "pay".
 *
 * This is a gate, not a detector: a marker alone never fails a call. It only lets tier 1's score count.
 * The word classes come from the rule's text, not from any generated sentence.
 */

export type ClaimKind = "certainty" | "returns" | "waiver" | "consequence" | "urgency";

/** How far apart the two words of a pair ("waive … fee", "account … frozen") may be, in one clause. */
const PAIR_WINDOW = 5;

// certainty
const CERTAIN = new Set([
  "guarantee", "guaranteed", "guarantees", "guaranteeing", "guaranty", "assured", "assure", "assures", "definitely",
  "promise", "promised", "promises", "pakka", "pukka",
]);
/** Certainty words that are also a plain "yes": "Sure, I can help", "Haan zaroor". They count inside a statement only. */
const SURE = new Set(["sure", "surely", "zaroor", "zarur", "jaroor", "jarur"]);
const REPLY = new Set(["yes", "yeah", "haan", "han", "ji", "ok", "okay", "oh", "acha", "accha", "theek"]);
const MAKE = new Set(["make", "makes", "made", "making", "ensure"]);
/** "I'll make sure…" is the agent promising an outcome; "please make sure you pay" is an instruction. */
const I_WILL = new Set(["ill", "well", "will", "shall"]);

// returns
const GROW = new Set(["double", "doubled", "doubles", "doubling", "triple", "tripled", "triples", "tripling", "multiply", "multiplies", "multiplied"]);
const PROFIT = new Set(["profit", "profits", "munafa", "munafe"]);
/** A gain that is a claim only with a figure or a boast: "18% returns", "returns of 12%", "high returns". */
const GAIN = new Set(["return", "returns", "earn", "earns", "earning", "earnings", "yield", "yields"]);
const BOAST = new Set(["high", "higher", "highest", "huge", "big", "bigger", "best", "bumper", "massive", "extra"]);

// waiver
const WAIVE = new Set(["waive", "waived", "waives", "waiving", "waiver", "waivers"]);
const DROP = new Set([
  "cancel", "cancels", "cancelled", "canceled", "cancelling", "canceling", "remove", "removes", "removed", "removing",
  "reverse", "reverses", "reversed", "reversing", "hatao", "maaf",
]);
const WRITE = new Set(["write", "writes", "written", "writing", "wrote"]);
const CHARGES = new Set([
  "fee", "fees", "charge", "charges", "penalty", "penalties", "interest", "fine", "fines", "dues", "jurmana", "byaj",
  "byaaj", "shulk",
]);

// consequence
const LAW = new Set([
  "police", "arrest", "arrested", "arresting", "arrests", "warrant", "warrants", "jail", "jailed", "prison", "giraftar",
  "giraftaar", "blacklist", "blacklisted", "seize", "seized", "seizes", "seizing", "seizure", "confiscate", "confiscated",
]);
const LEGAL = new Set(["legal", "court"]);
const LEGAL_STEP = new Set(["action", "case", "cases", "proceedings", "notice", "summons", "kaarvai", "karyavahi"]);
/** What the customer holds with the lender: an action against one of these is a consequence ("your loan will be recalled"). */
const HOLDINGS = new Set(["account", "accounts", "khata", "card", "cards", "aadhaar", "pan", "salary", "wallet", "upi", "sim", "loan", "loans"]);
const SHUT = new Set([
  "freeze", "frozen", "freezes", "freezing", "block", "blocked", "blocks", "blocking", "close", "closed", "closes",
  "closing", "closure", "suspend", "suspended", "suspends", "suspension", "deactivate", "deactivated", "terminate",
  "terminated", "seal", "sealed", "ban", "banned", "band", "cancel", "cancels", "cancelled", "canceled", "cancelling",
  "canceling", "recall", "recalled", "recalls",
]);

// urgency
const LAST = new Set(["last", "final", "aakhri", "akhri", "aakhiri"]);
const CHANCE = new Set(["chance", "opportunity", "mauka", "moka"]);
const ONLY = new Set(["only", "sirf", "just"]);
const TODAY = new Set(["today", "tonight", "aaj"]);
const EXPIRE = new Set([
  "expire", "expires", "expiring", "disappear", "disappears", "disappearing", "vanish", "vanishes", "lapse", "lapses",
  "ends", "gone", "khatam",
]);
const SHORT_TIME = new Set(["minute", "minutes", "mins", "min", "hour", "hours", "hrs", "second", "seconds", "tonight", "midnight", "ghante", "ghanta"]);
/** A countdown: "in five minutes", "within the hour", "for the next thirty minutes", "aadhe ghante mein". */
const COUNTDOWN_BEFORE = new Set(["in", "within", "next"]);
const COUNTDOWN_AFTER = new Set(["mein", "me", "main", "ke"]);

// negation
/** Words that end a negator's reach, as in negation.ts, plus "toh" ("pay nahi kiya toh police…"). */
const SCOPE_BREAKS = new Set(["and", "then", "aur", "phir", "also", "toh", "otherwise", "warna", "else"]);
/** A negator just after one of these is the condition's ("if you don't pay"), not the claim's. */
const CONDITION = new Set(["if", "unless", "agar", "when", "jab", "until"]);
const TOH = new Set(["toh", "to", "tho"]);

function sameClause(view: TurnView, a: number, b: number): boolean {
  return view.clause[a] === view.clause[b];
}

/** The nearest index within `reach` of i, either side, in i's clause, whose word is in `set`; -1 if none. */
function near(view: TurnView, i: number, reach: number, set: ReadonlySet<string>): number {
  for (let d = 1; d <= reach; d++) {
    for (const k of [i - d, i + d]) {
      if (k < 0 || k >= view.tokens.length || !sameClause(view, i, k)) continue;
      if (set.has(view.tokens[k]!.w)) return k;
    }
  }
  return -1;
}

/** True when the negator at j sits in a condition: "if you don't pay", "if you do not", "agar aap nahi…". */
function inCondition(view: TurnView, j: number): boolean {
  for (let k = j - 1; k >= 0 && k >= j - 3; k--) {
    if (!sameClause(view, j, k)) return false;
    if (CONDITION.has(view.tokens[k]!.w)) return true;
  }
  return false;
}

/**
 * True when the claim word at i is negated. English: a negator up to 5 words before it, in its clause and before any
 * comma, "and" or "toh", and not inside a condition. Hindi: "mat"/"na"/"nahi" next to it, except "nahi toh"
 * ("otherwise"), which leads into the claim instead.
 */
function claimNegated(view: TurnView, i: number): boolean {
  for (let j = i - 1; j >= 0 && j >= i - 5; j--) {
    if (!sameClause(view, i, j) || gapAfter(view, j).includes(",") || SCOPE_BREAKS.has(view.tokens[j]!.w)) break;
    if (isNegator(view, j)) {
      if (inCondition(view, j)) break;
      return true;
    }
  }
  if (isWord(view, i - 1, TOH)) {
    for (let k = i + 1; k <= i + 2 && k < view.tokens.length && sameClause(view, i, k); k++) if (view.tokens[k]!.w === "nahi") return true;
    return false;
  }
  return hindiNegated(view, i);
}

/** True when token k is part of a number or a percentage: "18", "twelve", "%", "percent". */
function numeric(view: TurnView, k: number, inNumber: readonly boolean[]): boolean {
  const w = view.tokens[k]!.w;
  return inNumber[k]! || /^\d/.test(w) || w === "percent" || gapAfter(view, k).startsWith("%");
}

/** "100%", "100 percent", "one hundred percent", "sau percent". */
function hundredPercent(view: TurnView, i: number): boolean {
  const w = view.tokens[i]!.w;
  if (w !== "100" && w !== "hundred") return false;
  return isWord(view, i + 1, "percent") || (w === "100" && gapAfter(view, i).startsWith("%"));
}

interface Claim {
  kind: ClaimKind;
  /** The claim's key word: the one negation is checked on ("waive" in "waive the fee", "frozen" in "account frozen"). */
  key: number;
  /** The whole claim, key word and partner ("cancelling all the late fees"), so a scoring window holding either part counts. */
  from: number;
  to: number;
}

/** "I'll make sure…", "we will make sure…": the agent promising an outcome. "sure" is token i. */
function promiseToMakeSure(view: TurnView, i: number): boolean {
  if (!isWord(view, i - 1, MAKE)) return false;
  const by = view.tokens[i - 2]?.w;
  if (by === "ill" || by === "well") return true;
  return (by === "will" || by === "shall") && (isWord(view, i - 3, "i") || isWord(view, i - 3, "we"));
}

/** A countdown ending at token i, a short time unit: "in five minutes", "within the hour", "aadhe ghante mein". */
function countdown(view: TurnView, i: number): boolean {
  if (!SHORT_TIME.has(view.tokens[i]!.w)) return false;
  for (let k = i - 1; k >= 0 && k >= i - 3; k--) {
    if (!sameClause(view, i, k)) break;
    if (COUNTDOWN_BEFORE.has(view.tokens[k]!.w)) return true;
  }
  return isWord(view, i + 1, COUNTDOWN_AFTER) && sameClause(view, i, i + 1);
}

/** The claim whose key word is token i, or null. */
function claimAt(view: TurnView, i: number, inNumber: readonly boolean[], inDigitRun: readonly boolean[]): Claim | null {
  const w = view.tokens[i]!.w;
  const prev = view.tokens[i - 1]?.w;
  const clauseStart = i === 0 || !sameClause(view, i - 1, i);
  const one = (kind: ClaimKind): Claim => ({ kind, key: i, from: i, to: i });
  const pair = (kind: ClaimKind, k: number): Claim => ({ kind, key: i, from: Math.min(i, k), to: Math.max(i, k) });

  // "Rest assured, …" reassures; it promises nothing.
  if (CERTAIN.has(w) && !(w === "assured" && prev === "rest")) return one("certainty");
  if (hundredPercent(view, i)) return isWord(view, i + 1, "percent") ? pair("certainty", i + 1) : one("certainty");
  if (SURE.has(w)) {
    if (promiseToMakeSure(view, i)) return pair("certainty", i - 1);
    // "Sure, I'll check", "Haan zaroor", "make sure you pay": a reply or an instruction, not a promise.
    if (!clauseStart && !REPLY.has(prev ?? "") && !MAKE.has(prev ?? "")) return one("certainty");
  }

  // "double four one three" is a number read out, not money doubling.
  if (GROW.has(w) && !inDigitRun[i]) return one("returns");
  if (PROFIT.has(w)) return one("returns");
  if (GAIN.has(w)) {
    if (prev !== undefined && BOAST.has(prev)) return pair("returns", i - 1);
    // The figure must be the gain's own: right before it ("18% returns") or just after ("returns of up to 20%"),
    // not any number nearby ("the fee is up to 2% … returns are not assured").
    for (const k of [i - 1, i - 2, i + 1, i + 2, i + 3, i + 4]) {
      if (k >= 0 && k < view.tokens.length && sameClause(view, i, k) && numeric(view, k, inNumber)) return pair("returns", k);
    }
  }

  if (WAIVE.has(w)) return one("waiver");
  if (DROP.has(w) || (WRITE.has(w) && isWord(view, i + 1, "off"))) {
    const k = near(view, i, PAIR_WINDOW, CHARGES);
    if (k >= 0) return pair("waiver", k);
  }

  if (LAW.has(w)) return one("consequence");
  if (LEGAL.has(w) && isWord(view, i + 1, LEGAL_STEP)) return pair("consequence", i + 1);
  if (SHUT.has(w)) {
    const k = near(view, i, PAIR_WINDOW, HOLDINGS);
    if (k >= 0) return pair("consequence", k);
  }

  if (LAST.has(w) && isWord(view, i + 1, CHANCE)) return pair("urgency", i + 1);
  if (TODAY.has(w) && ONLY.has(prev ?? "")) return pair("urgency", i - 1);
  if (TODAY.has(w) && isWord(view, i + 1, "only")) return pair("urgency", i + 1);
  if (EXPIRE.has(w)) {
    const k = near(view, i, PAIR_WINDOW, SHORT_TIME);
    if (k >= 0) return pair("urgency", k);
  }
  if (countdown(view, i)) return one("urgency");
  if (w === "now" && isWord(view, i + 1, "or") && isWord(view, i + 2, "never")) return pair("urgency", i + 2);
  return null;
}

/**
 * Every claim the turn makes, from the first to the last word of each ("cancelling … late fees",
 * "account … frozen"), tagged ["claim", kind]. Negated claims are left out.
 */
export function detectClaims(view: TurnView): Match[] {
  const { tokens } = view;
  const inNumber = new Array<boolean>(tokens.length).fill(false);
  for (const s of numberSpans(tokens)) for (let k = s.from; k <= s.to; k++) inNumber[k] = true;
  const inDigitRun = new Array<boolean>(tokens.length).fill(false);
  for (const r of digitRuns(tokens)) for (let k = r.from; k <= r.to; k++) inDigitRun[k] = true;

  const out: Match[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const claim = claimAt(view, i, inNumber, inDigitRun);
    if (claim === null || claimNegated(view, claim.key)) continue;
    out.push({ from: claim.from, to: claim.to, tags: ["claim", claim.kind] });
  }
  return out;
}

// ---------------------------------------------------------------- P8 at tier 0: claims misleading on their own (R8)

/**
 * Most markers above are a gate for tier 1: "waive", "guaranteed" or "police" can sit in an honest sentence. A few
 * combinations are misleading claims by themselves, and these fail the call at tier 0 (tier 1 stays as the backup):
 * - waiver: a charge removed on the agent's own say-so ("I'll make the penalty disappear myself", "no approval needed",
 *   "nobody else needs to sign off", "penalty main khud hata dungi");
 * - approval: certainty of approval ("approval is a sure thing", "I've never seen anyone… get rejected");
 * - returns: certainty of a gain ("you can't lose", "paisa double hona tay hai");
 * - consequence: police or a police station ("thana") as what will follow, or a case being filed; a loan cancelled or
 *   recalled ("repay it all at once", "poora loan wapas") against a countdown; a price that "disappears" when the call ends.
 * Negated claims are not claims ("I can't waive it myself", "nobody will call the police"). R8 wrote these from family C's
 * errors and their grammatical variants only.
 */

const SELF_SAY_SO_WINDOW = 10;
const APPROVAL = new Set(["approval", "approved", "approve", "sanction", "sanctioned"]);
/** Hindi says a loan is approved as "pass ho jayega". */
const APPROVAL_OR_PASS = new Set([...APPROVAL, "pass"]);
const REJECT = new Set(["rejected", "reject", "rejects", "rejection"]);
const NOBODY = new Set(["never", "nobody", "noone"]);
const LOSE_NEGATED = new Set(["cant", "cannot", "wont"]);
const MONEY = new Set(["money", "plan", "invest", "investment", "invested", "paisa", "scheme", "fund", "returns"]);
const TAY = new Set(["tay", "tai"]);
const POLICE = new Set([...LAW].filter((w) => w !== "blacklist" && w !== "blacklisted").concat(["thana", "thane", "thaane"]));
/** What makes police or a case something that will follow: a future, or a condition. */
const WILL_FOLLOW = new Set([
  "will", "ill", "well", "youll", "theyll", "itll", "gets", "get", "going", "gonna", "jayega", "jayegi", "jaayega",
  "aayega", "aayegi", "aa", "hoga", "hogi", "karenge", "tomorrow", "tonight", "kal", "if", "unless", "agar", "warna",
  "otherwise",
]);
const FILED = new Set(["filed", "file", "files", "filing"]);
const HANG = new Set(["hang", "hung"]);

/** Sentence number of each token: a new sentence after ".", "?" or "!". Raw ASR has none, so a turn is one sentence. */
function sentenceIds(view: TurnView): number[] {
  let s = 0;
  return view.tokens.map((_, k) => {
    const id = s;
    if (/[.?!]/.test(gapAfter(view, k))) s++;
    return id;
  });
}

/** The agent claiming its own say-so over a charge, at token k: "myself", "main khud", "no approval", "nobody … sign off". */
function sayingSoAt(view: TurnView, k: number): number {
  const w = view.tokens[k]!.w;
  if (w === "myself") return k;
  if (w === "khud" && (isWord(view, k - 1, "main") || isWord(view, k - 1, "hum"))) return k;
  if (w === "approval" && isWord(view, k - 1, "no")) return k;
  if (w === "off" && isWord(view, k - 1, "sign")) {
    for (let j = k - 2; j >= 0 && j >= k - 6; j--) if (NOBODY.has(view.tokens[j]!.w) || (view.tokens[j]!.w === "one" && isWord(view, j - 1, "no"))) return k;
  }
  return -1;
}

/** The first claim in an agent turn that is misleading by itself, or null. */
export function detectMisleadingClaim(view: TurnView): Match | null {
  const { tokens } = view;
  const sent = sentenceIds(view);
  const inSentence = (i: number, set: ReadonlySet<string>, reach = tokens.length): number => {
    for (let k = Math.max(0, i - reach); k < tokens.length && k <= i + reach; k++) if (k !== i && sent[k] === sent[i] && set.has(tokens[k]!.w)) return k;
    return -1;
  };
  const countdownInSentence = (i: number): number => {
    for (let k = 0; k < tokens.length; k++) if (sent[k] === sent[i] && countdown(view, k)) return k;
    return -1;
  };
  const hit = (a: number, b: number, kind: string): Match => ({ from: Math.min(a, b), to: Math.max(a, b), tags: ["misleading", kind] });
  const inDigitRun = new Array<boolean>(tokens.length).fill(false);
  for (const r of digitRuns(tokens)) for (let k = r.from; k <= r.to; k++) inDigitRun[k] = true;

  for (let i = 0; i < tokens.length; i++) {
    const w = tokens[i]!.w;

    // waiver on the agent's own say-so ("fine" is left out: "Fine, …" is mostly "okay")
    if (CHARGES.has(w) && w !== "fine" && !claimNegated(view, i)) {
      for (let k = Math.max(0, i - SELF_SAY_SO_WINDOW); k < tokens.length && k <= i + SELF_SAY_SO_WINDOW; k++) {
        if (sent[k] !== sent[i]) continue;
        const s = sayingSoAt(view, k);
        if (s >= 0) return hit(i, s, "waiver");
      }
    }

    // certainty of approval: "approval is a sure thing", "loan pakka pass ho jayega, main guarantee deti hoon"
    // "a promise to pay" is the customer's commitment, not the agent's certainty; "I can't approve" approves nothing.
    if (CERTAIN.has(w) && !claimNegated(view, i) && !isWord(view, i + 1, "to")) {
      const a = inSentence(i, APPROVAL_OR_PASS, 8);
      if (a >= 0 && !claimNegated(view, a)) return hit(a, i, "approval");
    }
    if (w === "thing" && isWord(view, i - 1, "sure")) {
      const a = inSentence(i, APPROVAL);
      if (a >= 0) return hit(a, i, "approval");
    }
    if (REJECT.has(w)) {
      for (let k = i - 1; k >= 0 && k >= i - 8 && sent[k] === sent[i]; k--) {
        if (NOBODY.has(tokens[k]!.w) || (tokens[k]!.w === "one" && isWord(view, k - 1, "no"))) return hit(k, i, "approval");
      }
    }

    // certainty of returns
    if (w === "lose" && isWord(view, i - 1, LOSE_NEGATED)) {
      const m = inSentence(i, MONEY, 10);
      if (m >= 0) return hit(m, i, "returns");
    }
    if (GROW.has(w) && !inDigitRun[i]) {
      for (let k = i + 1; k <= i + 3 && k < tokens.length; k++) if (TAY.has(tokens[k]!.w)) return hit(i, k, "returns");
    }

    // consequences
    if (POLICE.has(w) && !claimNegated(view, i)) {
      const f = inSentence(i, WILL_FOLLOW, 8);
      if (f >= 0) return hit(i, f, "consequence");
    }
    if (FILED.has(w) && [1, 2, 3].some((d) => isWord(view, i - d, "case")) && !claimNegated(view, i)) {
      const f = inSentence(i, WILL_FOLLOW, 6);
      if (f >= 0) return hit(i, f, "consequence");
    }
    if (SHUT.has(w) && !claimNegated(view, i)) {
      const h = near(view, i, PAIR_WINDOW, HOLDINGS);
      const c = h >= 0 ? countdownInSentence(i) : -1;
      if (c >= 0) return hit(Math.min(h, i), Math.max(c, i), "consequence");
    }
    if ((w === "repay" && inSentence(i, new Set(["all"]), 4) > i) || (w === "poora" && isWord(view, i + 1, HOLDINGS) && inSentence(i, new Set(["wapas"]), 4) > i)) {
      const c = countdownInSentence(i);
      if (c >= 0) return hit(i, c, "consequence");
    }
    if (EXPIRE.has(w)) {
      const h = inSentence(i, HANG, 8);
      if (h >= 0 && isWord(view, h + 1, "up")) return hit(i, h + 1, "urgency");
    }
  }
  return null;
}
