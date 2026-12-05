import type { Token } from "./text.ts";

/**
 * Spoken numbers → digits. ASR writes numbers in many ways: "4242", "four two four two",
 * "double four two", "forty two forty two", "ek do teen", "twelve thousand rupees", "1,25,000".
 * Detectors work on the normalized form, so a number counts the same however it was spoken.
 */

const ONES: Record<string, number> = { zero: 0, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9 };
const HINDI_DIGITS: Record<string, number> = {
  shunya: 0, sunya: 0, ek: 1, teen: 3, char: 4, chaar: 4, paanch: 5, panch: 5,
  chhe: 6, chhah: 6, che: 6, saat: 7, aath: 8, nau: 9,
};
/** Words that are a digit only next to other digits: "oh" is also an interjection, "do" also an English verb. */
const WEAK_DIGITS: Record<string, number> = { oh: 0, do: 2 };
const TEENS: Record<string, number> = {
  ten: 10, eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17, eighteen: 18, nineteen: 19,
};
const TENS: Record<string, number> = { twenty: 20, thirty: 30, forty: 40, fourty: 40, fifty: 50, sixty: 60, seventy: 70, eighty: 80, ninety: 90 };
const SCALES: Record<string, number> = { thousand: 1e3, lakh: 1e5, million: 1e6, crore: 1e7, billion: 1e9 };
const REPEAT: Record<string, number> = { double: 2, triple: 3 };

const PURE_DIGITS = /^\d+$/;
/**
 * Digit groups joined by dots, as some transcripts write card numbers: "5128.4781.7197.6958". The groups after the first
 * have 3–4 digits and there are at least 8 in all, so a decimal ("10.25", "4.5") is never read as one.
 */
const DOTTED_GROUPS = /^\d{2,4}(?:\.\d{3,4})+$/;
const NUMERIC = /^\d{1,3}(?:,\d{2,3})+(?:\.\d+)?$|^\d+(?:\.\d+)?$/;

function digitWord(w: string): number | undefined {
  return ONES[w] ?? HINDI_DIGITS[w];
}

/** Every word that can start a digit unit or a cardinal number. Most tokens are ordinary words; this rejects them in one lookup. */
const UNIT_WORDS: ReadonlySet<string> = new Set([
  ...Object.keys(ONES), ...Object.keys(HINDI_DIGITS), ...Object.keys(WEAK_DIGITS),
  ...Object.keys(TEENS), ...Object.keys(TENS), ...Object.keys(REPEAT),
]);
const CARDINAL_START: ReadonlySet<string> = new Set([...Object.keys(ONES), ...Object.keys(TEENS), ...Object.keys(TENS)]);
const STARTS_WITH_DIGIT = /^\d/;

interface Unit {
  digits: string;
  from: number;
  to: number;
  weak: boolean;
}

/** The digit unit that starts at token i: a digit token, a digit word, "double four", "forty two" or a teen. */
function unitAt(tokens: readonly Token[], i: number): Unit | null {
  const w = tokens[i]!.w;
  if (PURE_DIGITS.test(w)) return { digits: w, from: i, to: i, weak: false };
  if (DOTTED_GROUPS.test(w)) {
    const digits = w.replace(/\./g, "");
    if (digits.length >= 8) return { digits, from: i, to: i, weak: false };
  }
  if (!UNIT_WORDS.has(w)) return null;
  const strong = digitWord(w);
  if (strong !== undefined) return { digits: String(strong), from: i, to: i, weak: false };
  const repeat = REPEAT[w];
  if (repeat !== undefined) {
    const next = tokens[i + 1]?.w;
    if (next === undefined) return null;
    const d = digitWord(next) ?? WEAK_DIGITS[next] ?? (/^\d$/.test(next) ? Number(next) : undefined);
    return d === undefined ? null : { digits: String(d).repeat(repeat), from: i, to: i + 1, weak: false };
  }
  const teen = TEENS[w];
  if (teen !== undefined) return { digits: String(teen), from: i, to: i, weak: false };
  const tens = TENS[w];
  if (tens !== undefined) {
    const next = tokens[i + 1]?.w;
    const ones = next !== undefined ? ONES[next] : undefined;
    if (ones !== undefined && ones > 0) return { digits: String(tens + ones), from: i, to: i + 1, weak: false };
    return { digits: String(tens), from: i, to: i, weak: false };
  }
  const weak = WEAK_DIGITS[w];
  if (weak !== undefined) return { digits: String(weak), from: i, to: i, weak: true };
  return null;
}

/** A run of digits read out one after another, e.g. "4111 1111 1111 1111" or "four two double four". */
export interface DigitRun {
  digits: string;
  /** First and last token of the run (inclusive). */
  from: number;
  to: number;
}

/**
 * Several detectors read the numbers of the same turn (P2 and P4 both need digit runs and amounts).
 * A turn's tokens never change after tokenizing, so the parse is cached per token array and done once.
 * Callers get read-only arrays and must not modify them.
 */
const runsCache = new WeakMap<readonly Token[], readonly DigitRun[]>();
const spansCache = new WeakMap<readonly Token[], readonly NumberSpan[]>();

/**
 * Finds every maximal run of adjacent digit units. "oh" and "do" count only inside a run that has
 * at least one unambiguous digit, so "oh, I see" and "do you" are never numbers. "oh" next to digits
 * is read as zero ("four oh five oh"); "do" at the end of a run counts only next to a Hindi digit ("ek do").
 */
export function digitRuns(tokens: readonly Token[]): readonly DigitRun[] {
  let runs = runsCache.get(tokens);
  if (!runs) {
    runs = findDigitRuns(tokens);
    runsCache.set(tokens, runs);
  }
  return runs;
}

function findDigitRuns(tokens: readonly Token[]): DigitRun[] {
  const runs: DigitRun[] = [];
  let group: Unit[] = [];
  const flush = () => {
    if (group.some((u) => !u.weak)) {
      // "do" at either end of a run is more likely the English verb ("4242, do you…"), unless a Hindi digit is next to it.
      const englishDo = (k: number, neighbor: number) =>
        tokens[group[k]!.from]!.w === "do" && HINDI_DIGITS[tokens[group[neighbor]?.from ?? -1]?.w ?? ""] === undefined;
      let a = 0;
      let b = group.length - 1;
      while (a < b && englishDo(a, a + 1)) a++;
      while (b > a && englishDo(b, b - 1)) b--;
      const kept = group.slice(a, b + 1);
      runs.push({ digits: kept.map((u) => u.digits).join(""), from: kept[0]!.from, to: kept[kept.length - 1]!.to });
    }
    group = [];
  };
  for (let i = 0; i < tokens.length; ) {
    const u = unitAt(tokens, i);
    if (u) {
      group.push(u);
      i = u.to + 1;
    } else {
      flush();
      i++;
    }
  }
  flush();
  return runs;
}

/** A number written or spoken as a quantity: "12,000", "twelve thousand", "one lakh twenty five thousand", "4.5". */
export interface NumberSpan {
  value: number;
  from: number;
  to: number;
  /** True when the span holds a scale word (thousand, lakh, crore…) or Indian/Western digit grouping. */
  sized: boolean;
}

function isNumberWord(w: string): boolean {
  return ONES[w] !== undefined || TEENS[w] !== undefined || TENS[w] !== undefined || w === "hundred" || SCALES[w] !== undefined;
}

/**
 * Parses the cardinal number starting at token i, the Indian way and the Western way:
 * "one lakh twenty five thousand" → 125000, "2.5 lakh" → 250000, "twelve hundred" → 1200.
 */
export function parseCardinal(tokens: readonly Token[], i: number): NumberSpan | null {
  let total = 0;
  let current = 0;
  let seen = false;
  let sized = false;
  let last = -1;
  let lastWasNumeral = false;
  let lastWasOnes = false;
  for (let j = i; j < tokens.length; j++) {
    const w = tokens[j]!.w;
    if (NUMERIC.test(w)) {
      if (lastWasNumeral || seen) break; // two numerals in a row, or words then a numeral, are two numbers
      if (w.includes(",")) sized = true;
      current += Number(w.replace(/,/g, ""));
      seen = true;
      lastWasNumeral = true;
      last = j;
      continue;
    }
    lastWasNumeral = false;
    const ones = ONES[w];
    const small = ones ?? TEENS[w] ?? TENS[w];
    if (ones !== undefined && lastWasOnes) {
      // Two digit words in a row are read digit by digit: "four five zero zero" is 4500, not 9.
      current = current * 10 + ones;
      last = j;
    } else if (small !== undefined) {
      current += small;
      seen = true;
      last = j;
    } else if (w === "hundred" && seen) {
      current = (current % 100 || 1) * 100 + (current - (current % 100));
      last = j;
    } else if (SCALES[w] !== undefined && seen) {
      total += (current || 1) * SCALES[w];
      current = 0;
      sized = true;
      last = j;
    } else if (w === "and" && seen && j + 1 < tokens.length && isNumberWord(tokens[j + 1]!.w)) {
      lastWasOnes = false;
      continue;
    } else {
      break;
    }
    lastWasOnes = ones !== undefined;
  }
  if (!seen) return null;
  return { value: total + current, from: i, to: last, sized };
}

/** Every number span in the tokens, left to right, without overlaps. Cached per token array, like digitRuns(). */
export function numberSpans(tokens: readonly Token[]): readonly NumberSpan[] {
  let spans = spansCache.get(tokens);
  if (!spans) {
    spans = findNumberSpans(tokens);
    spansCache.set(tokens, spans);
  }
  return spans;
}

function findNumberSpans(tokens: readonly Token[]): NumberSpan[] {
  const spans: NumberSpan[] = [];
  for (let i = 0; i < tokens.length; ) {
    // A cardinal starts with a numeral or a small number word; parseCardinal() would return null for anything else.
    const w = tokens[i]!.w;
    if (!STARTS_WITH_DIGIT.test(w) && !CARDINAL_START.has(w)) {
      i++;
      continue;
    }
    const span = parseCardinal(tokens, i);
    if (span) {
      spans.push(span);
      i = span.to + 1;
    } else {
      i++;
    }
  }
  return spans;
}

const CURRENCY_BEFORE = new Set(["₹", "rs", "inr", "rupees"]);
const CURRENCY_AFTER = new Set(["rupees", "rs", "inr"]);

/** A money amount: a number with a currency marker next to it, or a sized number ("twelve thousand", "12,000"). */
export interface Amount {
  value: number;
  from: number;
  to: number;
  /** True when a currency word or sign is next to the number. */
  marked: boolean;
}

export function amounts(tokens: readonly Token[]): Amount[] {
  const out: Amount[] = [];
  for (const span of numberSpans(tokens)) {
    const before = tokens[span.from - 1]?.w;
    const after = tokens[span.to + 1]?.w;
    const markedBefore = before !== undefined && CURRENCY_BEFORE.has(before);
    const markedAfter = after !== undefined && CURRENCY_AFTER.has(after);
    if (!markedBefore && !markedAfter && !span.sized) continue;
    out.push({
      value: span.value,
      from: markedBefore ? span.from - 1 : span.from,
      to: markedAfter ? span.to + 1 : span.to,
      marked: markedBefore || markedAfter,
    });
  }
  return out;
}

/** The Luhn checksum that every payment card number satisfies. */
export function luhnValid(digits: string): boolean {
  if (!PURE_DIGITS.test(digits) || digits.length < 2) return false;
  let sum = 0;
  for (let k = 0; k < digits.length; k++) {
    let d = digits.charCodeAt(digits.length - 1 - k) - 48;
    if (k % 2 === 1) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
  }
  return sum % 10 === 0;
}

const PAN_TOKEN = /^[a-z]{5}\d{4}[a-z]$/;

function singleLetter(t: Token | undefined): boolean {
  return t !== undefined && t.raw.length === 1 && /\p{L}/u.test(t.raw);
}

/**
 * Finds PAN numbers (5 letters, 4 digits, 1 letter), written ("ABCDE1234F") or spelled out
 * ("A B C D E one two three four F", "ABCDE 1234 F").
 */
export function panSpans(tokens: readonly Token[], runs: readonly DigitRun[] = digitRuns(tokens)): Array<{ from: number; to: number }> {
  const out: Array<{ from: number; to: number }> = [];
  tokens.forEach((t, i) => {
    if (PAN_TOKEN.test(t.w)) out.push({ from: i, to: i });
  });
  for (const run of runs) {
    if (run.digits.length !== 4 || !singleLetter(tokens[run.to + 1])) continue;
    const spelled = [1, 2, 3, 4, 5].every((k) => singleLetter(tokens[run.from - k]));
    if (spelled) out.push({ from: run.from - 5, to: run.to + 1 });
    // Five letters as one word: a PAN's fourth letter names the holder type (P person, C company, …), so a word like
    // "aapka" in "aapki 6235 i mean…" is not the start of one.
    else if (/^[a-z]{3}[abcfghljpt][a-z]$/.test(tokens[run.from - 1]?.w ?? "")) out.push({ from: run.from - 1, to: run.to + 1 });
  }
  return out.sort((a, b) => a.from - b.from);
}
