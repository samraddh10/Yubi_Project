import { canonical } from "./hinglish.ts";

/** One word, number or ₹ sign in a turn, with its position in the original text. */
export interface Token {
  /** The text exactly as written in the turn: always `text.slice(start, end)`. */
  raw: string;
  /** Lowercase, apostrophes removed, Hinglish variants mapped to one spelling. */
  w: string;
  start: number;
  end: number;
}

/** What a detector found: tokens from..to (inclusive) of one turn, plus tags that say what kind of thing it is. */
export interface Match {
  from: number;
  to: number;
  tags: string[];
}

/**
 * A turn's text, tokenized once and shared by every detector.
 * `clause[i]` numbers the clause token i is in; detectors keep negation and request scopes inside one clause.
 */
export interface TurnView {
  text: string;
  tokens: Token[];
  clause: number[];
}

// Grouped numbers ("1,25,000"), decimals ("10.5"), words with inner apostrophes ("don't"), letter-digit runs ("ABCDE1234F"), and ₹.
const TOKEN_RE = /\d{1,3}(?:,\d{2,3})+(?:\.\d+)?|\d+\.\d+|[\p{L}\p{M}\p{N}]+(?:['’][\p{L}\p{M}]+)*|₹/gu;

/** Acronyms that ASR often spells out letter by letter ("o t p", "C.V.V."). */
const ACRONYMS = new Set(["otp", "cvv", "cvc", "pin", "upi", "emi", "dnd", "atm", "kyc", "pan"]);

/** Words that start a new clause even when the transcript has no punctuation. */
const CLAUSE_WORDS = new Set(["but", "however", "although", "though", "whereas", "lekin", "magar", "kyunki", "because"]);
const CLAUSE_PUNCT = /[.!?;]/;

function isSingleLetter(t: Token): boolean {
  return t.raw.length === 1 && /\p{L}/u.test(t.raw);
}

/** Joins spelled-out acronyms ("o t p") into one token whose span covers all the letters. */
function mergeSpelledAcronyms(tokens: Token[], text: string): Token[] {
  const out: Token[] = [];
  for (let i = 0; i < tokens.length; ) {
    let j = i;
    // A run of single letters separated only by spaces, dots or hyphens.
    while (j < tokens.length && isSingleLetter(tokens[j]!) && (j === i || /^[\s.\-]*$/.test(text.slice(tokens[j - 1]!.end, tokens[j]!.start)))) j++;
    const run = j - i;
    if (run >= 3 && run <= 4) {
      let merged = false;
      for (let k = i; k + 3 <= j; k++) {
        const word = tokens.slice(k, k + 3).map((t) => t.w).join("");
        if (ACRONYMS.has(word)) {
          out.push(...tokens.slice(i, k));
          const start = tokens[k]!.start;
          const end = tokens[k + 2]!.end;
          out.push({ raw: text.slice(start, end), w: word, start, end });
          out.push(...tokens.slice(k + 3, j));
          merged = true;
          break;
        }
      }
      if (!merged) out.push(...tokens.slice(i, j));
      i = j;
    } else if (run > 0) {
      out.push(...tokens.slice(i, j));
      i = j;
    } else {
      out.push(tokens[i]!);
      i++;
    }
  }
  return out;
}

/** Splits text into tokens. Every token's `raw` is the exact substring at [start, end), so quotes built from tokens are always real substrings. */
export function tokenize(text: string): Token[] {
  const tokens: Token[] = [];
  for (const m of text.matchAll(TOKEN_RE)) {
    const raw = m[0];
    const start = m.index;
    tokens.push({ raw, w: canonical(raw.toLowerCase().replace(/['’]/g, "")), start, end: start + raw.length });
  }
  return mergeSpelledAcronyms(tokens, text);
}

/** Tokenizes a turn and numbers its clauses. */
export function analyze(text: string): TurnView {
  const tokens = tokenize(text);
  const clause: number[] = [];
  let c = 0;
  tokens.forEach((t, i) => {
    if (i > 0) {
      const gap = text.slice(tokens[i - 1]!.end, t.start);
      if (CLAUSE_PUNCT.test(gap) || CLAUSE_WORDS.has(t.w)) c++;
    }
    clause.push(c);
  });
  return { text, tokens, clause };
}

/** The original text covering tokens from..to (inclusive). */
export function quoteOf(view: TurnView, from: number, to: number): string {
  return view.text.slice(view.tokens[from]!.start, view.tokens[to]!.end);
}

/** The text between two adjacent tokens, e.g. ", " or " - ". */
export function gapAfter(view: TurnView, i: number): string {
  const next = view.tokens[i + 1];
  return next ? view.text.slice(view.tokens[i]!.end, next.start) : view.text.slice(view.tokens[i]!.end);
}

/** True when token i is the word `w`, or one of `ws`. Out-of-range indexes are never a match. */
export function isWord(view: TurnView, i: number, ws: string | ReadonlySet<string>): boolean {
  const t = view.tokens[i];
  if (!t) return false;
  return typeof ws === "string" ? t.w === ws : ws.has(t.w);
}

/** True when the words starting at token i are exactly `phrase`. */
export function matchesPhrase(view: TurnView, i: number, phrase: readonly string[]): boolean {
  for (let k = 0; k < phrase.length; k++) {
    if (view.tokens[i + k]?.w !== phrase[k]) return false;
  }
  return true;
}
