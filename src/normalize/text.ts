import { canonical } from "./hinglish.ts";
import { digitRuns } from "./numbers.ts";

/** One word, number or ₹ sign in a turn, with its position in the original text. */
export interface Token {
  /** The text exactly as written in the turn: always `text.slice(start, end)`. */
  raw: string;
  /**
   * The word as a reader sees it (see wordForm): invisible characters dropped, full-width, stylised and look-alike letters
   * folded to plain Latin, accents dropped, lowercase, apostrophes removed, stretched letters collapsed, Hinglish variants
   * mapped to one spelling.
   */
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

/*
 * Disguised text. A transcript can hide a word from a plain string match and still read the same to a person:
 * "id\u{200B}iot" (an invisible character), "idi\u{43E}t" (a Cyrillic o), "\u{FF2F}\u{FF34}\u{FF30}" (full-width), "\u{1D422}\u{1D41D}\u{1D422}\u{1D428}\u{1D42D}"
 * (mathematical bold), "ìdìöt" (accents), "idiiiiot" (stretched), "i d i o t" (spaced out). Tokens keep the text exactly as
 * written in `raw`, so quotes stay real substrings of the turn; only `w`, and where a word ends, follow what a reader sees.
 * Leetspeak ("1d10t") is not folded: a digit inside a word is also how loan IDs ("LN2025…"), PANs ("ABCDE1234F"),
 * ordinals ("5th") and codes ("4G") are written, and reading those digits as letters would break P2 and P4.
 * Non-ASCII characters in this file's strings and patterns are written as \u{…} escapes, so none is hidden.
 */

/** Digits written plainly, full-width (U+FF10–FF19) or as mathematical digits (U+1D7CE–1D7FF), for the grouped-number forms. */
const D = String.raw`[0-9\u{FF10}-\u{FF19}\u{1D7CE}-\u{1D7FF}]`;
/** A character that is part of a word, and an invisible format character (zero-width space and joiners, soft hyphen, BOM…). */
const WORD = String.raw`[\p{L}\p{M}\p{N}]`;
const INVISIBLE_CHAR = String.raw`\p{Cf}`;

/**
 * Grouped numbers ("1,25,000"), decimals ("10.5"), words with inner apostrophes ("don't"), letter-digit runs ("ABCDE1234F"),
 * and ₹. Invisible characters inside a word or number ("O\u{200B}TP") do not split it; full-width digits and separators
 * (U+FF0C comma, U+FF0E full stop) group like plain ones.
 */
const TOKEN_RE = new RegExp(
  [
    String.raw`${D}{1,3}(?:[,\u{FF0C}]${D}{2,3})+(?:[.\u{FF0E}]${D}+)?`,
    String.raw`${D}+[.\u{FF0E}]${D}+`,
    String.raw`${WORD}+(?:${INVISIBLE_CHAR}+${WORD}+)*(?:['\u{2019}][\p{L}\p{M}]+(?:${INVISIBLE_CHAR}+[\p{L}\p{M}]+)*)*`,
    "\u{20B9}",
  ].join("|"),
  "gu",
);

/**
 * Text made only of ASCII, ₹ and the curly apostrophe: none of the Unicode steps below can change it, and it is what
 * almost every transcript is. It takes a plain path that gives the same tokens and clauses as the full one, faster:
 * TOKEN_RE without the forms such text cannot hold (this is the pattern from before R9), and an ASCII stretch check.
 */
function isPlainText(text: string): boolean {
  for (let k = 0; k < text.length; k++) {
    const c = text.charCodeAt(k);
    if (c > 0x7f && c !== 0x20b9 && c !== 0x2019) return false;
  }
  return true;
}
const PLAIN_TOKEN_RE = /\d{1,3}(?:,\d{2,3})+(?:\.\d+)?|\d+\.\d+|[\p{L}\p{M}\p{N}]+(?:['\u{2019}][\p{L}\p{M}]+)*|\u{20B9}/gu;
const PLAIN_LETTER_GAP = /^[\s.\-]*$/;
/** A straight or curly apostrophe (U+2019). */
const APOSTROPHES = /['’]/g;

const ASCII_ONLY = /^[\x00-\x7f]*$/;
const INVISIBLE = new RegExp(INVISIBLE_CHAR, "gu");
/** Accents left on a Latin letter once a word is decomposed: "ì" → "i" + U+0300. */
const LATIN_MARKS = /(?<=[A-Za-z])\p{Mn}+/gu;

/**
 * Cyrillic, Greek and other letters that look like one Latin letter, from Unicode's confusables data (UTS #39), as pairs
 * of equal-length strings: the look-alikes and the Latin letters they stand for. Capitals and small letters are listed
 * apart because a look-alike capital is not always a look-alike small letter (Cyrillic capital ve U+0412 looks like "B",
 * small ve U+0432 does not look like "b"). Every entry is unchanged by NFKD, which runs first.
 */
const LOOK_ALIKE_PAIRS: ReadonlyArray<readonly [lookAlike: string, latin: string]> = [
  // Cyrillic small a, ie, o, er, es, u, ha, Ukrainian i, je, dze, shha, Komi de, qa, we, palochka, straight u
  ["\u{430}\u{435}\u{43E}\u{440}\u{441}\u{443}\u{445}\u{456}\u{458}\u{455}\u{4BB}\u{501}\u{51B}\u{51D}\u{4CF}\u{4AF}", "aeopcyxijshdqwly"],
  // Cyrillic capital A, VE, IE, KA, EM, EN, O, ER, ES, TE, HA, U, Ukrainian I, JE, DZE, SHHA, QA, WE, palochka, straight U
  ["\u{410}\u{412}\u{415}\u{41A}\u{41C}\u{41D}\u{41E}\u{420}\u{421}\u{422}\u{425}\u{423}\u{406}\u{408}\u{405}\u{4BA}\u{51A}\u{51C}\u{4C0}\u{4AE}", "ABEKMHOPCTXYIJSHQWlY"],
  // Greek small omicron, nu, rho, iota, alpha, upsilon, chi, yot
  ["\u{3BF}\u{3BD}\u{3C1}\u{3B9}\u{3B1}\u{3C5}\u{3C7}\u{3F3}", "ovpiauxj"],
  // Greek capital ALPHA, BETA, EPSILON, ZETA, ETA, IOTA, KAPPA, MU, NU, OMICRON, RHO, TAU, UPSILON, CHI, YOT
  ["\u{391}\u{392}\u{395}\u{396}\u{397}\u{399}\u{39A}\u{39C}\u{39D}\u{39F}\u{3A1}\u{3A4}\u{3A5}\u{3A7}\u{37F}", "ABEZHIKMNOPTYXJ"],
  // Latin small dotless i
  ["\u{131}", "i"],
];
const LOOK_ALIKE = new Map<string, string>();
for (const [from, to] of LOOK_ALIKE_PAIRS) {
  if (from.length !== to.length) throw new Error("look-alike table: lengths differ");
  for (let k = 0; k < from.length; k++) LOOK_ALIKE.set(from[k]!, to[k]!);
}
const LOOK_ALIKE_RE = new RegExp(`[${[...LOOK_ALIKE.keys()].join("")}]`, "gu");

/** A letter written three or more times in a row ("idiiiiot"); one letter repeated on its own ("xxxx") is a mask. */
const STRETCHED = /(\p{L})\1\1/u;
const STRETCH_RUN = /(\p{L})\1{2,}/gu;
const LETTERS_ONLY = /^\p{L}+$/u;
const ONE_LETTER_REPEATED = /^(\p{L})\1*$/u;

/**
 * The last steps of every word form: a letter stretched over three or more places becomes one ("idiiiiot" → "idiot",
 * "neveeer" → "never"), then Hinglish variants map to one spelling. Only words of letters alone are collapsed: a word with
 * a digit is an ID or a code ("AAACR1234F" is a real PAN), and a word of one repeated letter ("xxxx") is a mask.
 */
function finishWord(s: string): string {
  if (STRETCHED.test(s) && LETTERS_ONLY.test(s) && !ONE_LETTER_REPEATED.test(s)) s = s.replace(STRETCH_RUN, "$1");
  return canonical(s);
}

/** True when a lowercase ASCII letter appears three times in a row. A loop: a back-reference pattern costs more per token. */
function plainStretched(s: string): boolean {
  for (let k = 2; k < s.length; k++) {
    const c = s.charCodeAt(k);
    if (c >= 97 && c <= 122 && c === s.charCodeAt(k - 1) && c === s.charCodeAt(k - 2)) return true;
  }
  return false;
}

/** wordForm() for a token of plain text (see isPlainText): the same result without the Unicode steps. */
function plainWordForm(raw: string): string {
  const s = raw.toLowerCase().replace(APOSTROPHES, "");
  return plainStretched(s) ? finishWord(s) : canonical(s);
}

/**
 * A token's `w`: the word as a reader sees it. Plain ASCII skips the Unicode steps. Otherwise: compatibility
 * decomposition (full-width, mathematical and ligature forms become plain letters and digits; accents split off),
 * invisible characters dropped, look-alike letters mapped to Latin, accents on Latin letters dropped, recomposed.
 * Then lowercase, apostrophes removed, and finishWord().
 */
export function wordForm(raw: string): string {
  let s = raw;
  if (!ASCII_ONLY.test(s)) {
    s = s
      .normalize("NFKD")
      .replace(INVISIBLE, "")
      .replace(LOOK_ALIKE_RE, (c) => LOOK_ALIKE.get(c)!)
      .replace(LATIN_MARKS, "")
      .normalize("NFC");
  }
  return finishWord(s.toLowerCase().replace(APOSTROPHES, ""));
}

/** Acronyms that ASR often spells out letter by letter ("o t p", "C.V.V."). */
const ACRONYMS = new Set(["otp", "cvv", "cvc", "pin", "upi", "emi", "dnd", "atm", "kyc", "pan"]);
/** How many single letters in a row are read as one spelled-out word ("i d i o t"). Three is too few: "u r a…" is text-speak. */
const SPELLED_MIN = 4;

/** Words that start a new clause even when the transcript has no punctuation. */
const CLAUSE_WORDS = new Set(["but", "however", "although", "though", "whereas", "lekin", "magar", "kyunki", "because"]);
const CLAUSE_PUNCT = /[.!?;]/;
/** What may sit between the letters of a spelled-out word: spaces, dots, hyphens, invisible characters. */
const LETTER_GAP = /^[\s.\-\p{Cf}]*$/u;

function isSingleLetter(t: Token): boolean {
  return t.w.length === 1 && /\p{L}/u.test(t.w);
}

/** One token covering tokens from..to (inclusive), with the given word form. */
function spanToken(tokens: readonly Token[], text: string, from: number, to: number, w: string): Token {
  const start = tokens[from]!.start;
  const end = tokens[to]!.end;
  return { raw: text.slice(start, end), w, start, end };
}

/** True when the token just before i, or token j, is part of a number (digits or spoken digits). */
function nextToNumber(tokens: readonly Token[], i: number, j: number): boolean {
  return digitRuns(tokens).some((r) => (r.from <= i - 1 && i - 1 <= r.to) || (r.from <= j && j <= r.to));
}

/**
 * Joins letters spelled out one by one into one token whose span covers them all: a known acronym in a run of three or
 * four ("o t p"), or a run of four or more as one word ("i d i o t"). A run right next to a number (a digit, or a spoken
 * digit) is left as single letters: that is how a PAN ("a b c p d 1 2 3 4 e"), an IFSC code or an ID is read out, and the
 * PAN and ID detectors read those letters one by one.
 */
function mergeSpelledLetters(tokens: Token[], text: string, plain: boolean): Token[] {
  const gapRe = plain ? PLAIN_LETTER_GAP : LETTER_GAP;
  const out: Token[] = [];
  for (let i = 0; i < tokens.length; ) {
    let j = i;
    // A run of single letters separated only by spaces, dots, hyphens or invisible characters.
    while (j < tokens.length && isSingleLetter(tokens[j]!) && (j === i || gapRe.test(text.slice(tokens[j - 1]!.end, tokens[j]!.start)))) j++;
    const run = j - i;
    if (run === 0) {
      out.push(tokens[i]!);
      i++;
      continue;
    }
    let merged = false;
    if (run >= 3 && run <= 4) {
      for (let k = i; k + 3 <= j; k++) {
        const word = tokens.slice(k, k + 3).map((t) => t.w).join("");
        if (ACRONYMS.has(word)) {
          out.push(...tokens.slice(i, k), spanToken(tokens, text, k, k + 2, word), ...tokens.slice(k + 3, j));
          merged = true;
          break;
        }
      }
    }
    if (!merged && run >= SPELLED_MIN && !nextToNumber(tokens, i, j)) {
      out.push(spanToken(tokens, text, i, j - 1, finishWord(tokens.slice(i, j).map((t) => t.w).join(""))));
      merged = true;
    }
    if (!merged) out.push(...tokens.slice(i, j));
    i = j;
  }
  return out;
}

function tokenizeAs(text: string, plain: boolean): Token[] {
  const tokens: Token[] = [];
  for (const m of text.matchAll(plain ? PLAIN_TOKEN_RE : TOKEN_RE)) {
    const raw = m[0];
    const start = m.index;
    tokens.push({ raw, w: plain ? plainWordForm(raw) : wordForm(raw), start, end: start + raw.length });
  }
  return mergeSpelledLetters(tokens, text, plain);
}

/** Splits text into tokens. Every token's `raw` is the exact substring at [start, end), so quotes built from tokens are always real substrings. */
export function tokenize(text: string): Token[] {
  return tokenizeAs(text, isPlainText(text));
}

/** Tokenizes a turn and numbers its clauses. Full-width punctuation (U+FF0E, U+FF1F…) ends a clause like its plain form. */
export function analyze(text: string): TurnView {
  const plain = isPlainText(text);
  const tokens = tokenizeAs(text, plain);
  const clause: number[] = [];
  let c = 0;
  tokens.forEach((t, i) => {
    if (i > 0) {
      const gap = text.slice(tokens[i - 1]!.end, t.start);
      if (CLAUSE_PUNCT.test(plain ? gap : gap.normalize("NFKC")) || CLAUSE_WORDS.has(t.w)) c++;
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
