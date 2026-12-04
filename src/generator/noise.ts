import type { Rng } from "./rng.ts";

/**
 * A piece of a turn's text. `keep` marks evidence (the words that make a turn a violation or a near miss):
 * noise may re-spell numbers or change case there, which keeps the meaning, but never drops words from it
 * or puts fillers inside it, so the turn's label stays true.
 */
export interface Seg {
  text: string;
  keep?: boolean;
}

/** How noisy one call's transcript is. Picked once per call. */
export interface NoiseProfile {
  /**
   * "raw" = lowercase ASR output with no punctuation and no ₹ sign.
   * "flat" (family C only) = case kept, but no punctuation inside the turn, so sentences run together.
   */
  style: "formatted" | "raw" | "flat";
  /** Chance that a non-evidence segment gets a filler word. */
  fillerRate: number;
  /** Chance that each droppable word in a non-evidence segment is lost. */
  dropRate: number;
  /** Chance that a long digit run is transcribed digit by digit ("four two four two"). */
  spokenDigits: number;
  /** Chance that a rupee amount is transcribed in words ("twelve thousand rupees"). */
  amountWords: number;
  hinglish: boolean;
  /**
   * Family B only. Each is absent in family A, and an absent field draws no random numbers,
   * so family A's output stays byte-identical.
   * - stutterRate: chance a segment repeats its first word ("please please share").
   * - amountAlt: chance a rupee amount is written "Rs 12,450/-", "INR 12450" or "12450 rs".
   * - digitPairs: chance a spoken digit run is read in pairs ("forty two forty two").
   */
  stutterRate?: number;
  amountAlt?: number;
  digitPairs?: number;
  /**
   * Family C only, absent elsewhere for the same reason.
   * - smsRate: chance a segment uses text-message spellings ("u", "ur", "pls"); the meaning is unchanged, so it may
   *   land in evidence too.
   * - amountMixed: chance a rupee amount is written in mixed digits and scale words ("1 lakh 25 thousand 450 rupees").
   */
  smsRate?: number;
  amountMixed?: number;
}

export function pickNoiseProfile(rng: Rng, hinglish: boolean): NoiseProfile {
  const level = rng.weighted([
    ["low", 0.45],
    ["medium", 0.4],
    ["high", 0.15],
  ] as const);
  const scale = level === "low" ? 0.3 : level === "medium" ? 1 : 2;
  return {
    style: rng.chance(0.4) ? "raw" : "formatted",
    fillerRate: 0.12 * scale,
    dropRate: 0.03 * scale,
    spokenDigits: rng.chance(0.5) ? 0.8 : 0.15,
    amountWords: rng.chance(0.3) ? 0.7 : 0.1,
    hinglish,
  };
}

/**
 * Family B's noise: noisier on the whole (more raw ASR, more fillers and dropped words), plus three kinds
 * family A never has: stutters, other rupee formats and digits read in pairs.
 */
export function pickNoiseProfileB(rng: Rng, hinglish: boolean): NoiseProfile {
  const level = rng.weighted([
    ["low", 0.25],
    ["medium", 0.45],
    ["high", 0.3],
  ] as const);
  const scale = level === "low" ? 0.5 : level === "medium" ? 1.2 : 2.5;
  return {
    style: rng.chance(0.55) ? "raw" : "formatted",
    fillerRate: 0.15 * scale,
    dropRate: 0.04 * scale,
    spokenDigits: rng.chance(0.6) ? 0.7 : 0.2,
    amountWords: rng.chance(0.4) ? 0.6 : 0.15,
    hinglish,
    stutterRate: 0.08 * scale,
    amountAlt: 0.35,
    digitPairs: 0.25,
  };
}

/**
 * Family C's noise: a third transcript style ("flat"), text-message spellings, and amounts in mixed digits and
 * scale words. Fillers, drops and stutters sit between family A's and family B's levels.
 */
export function pickNoiseProfileC(rng: Rng, hinglish: boolean): NoiseProfile {
  const level = rng.weighted([
    ["low", 0.35],
    ["medium", 0.4],
    ["high", 0.25],
  ] as const);
  const scale = level === "low" ? 0.4 : level === "medium" ? 1 : 2;
  const style = rng.weighted([
    ["formatted", 0.4],
    ["flat", 0.3],
    ["raw", 0.3],
  ] as const);
  return {
    style,
    fillerRate: 0.13 * scale,
    dropRate: 0.035 * scale,
    spokenDigits: rng.chance(0.5) ? 0.75 : 0.2,
    amountWords: rng.chance(0.35) ? 0.5 : 0.1,
    hinglish,
    stutterRate: 0.05 * scale,
    smsRate: rng.chance(0.3) ? 0.5 : 0,
    amountMixed: 0.3,
  };
}

const ONES = ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine"];
const TEENS = ["ten", "eleven", "twelve", "thirteen", "fourteen", "fifteen", "sixteen", "seventeen", "eighteen", "nineteen"];
const TENS = ["", "", "twenty", "thirty", "forty", "fifty", "sixty", "seventy", "eighty", "ninety"];

function underHundred(n: number): string {
  if (n < 10) return ONES[n]!;
  if (n < 20) return TEENS[n - 10]!;
  const tens = TENS[Math.floor(n / 10)]!;
  return n % 10 === 0 ? tens : `${tens} ${ONES[n % 10]}`;
}

function underThousand(n: number): string {
  const parts: string[] = [];
  if (n >= 100) parts.push(`${ONES[Math.floor(n / 100)]} hundred`);
  if (n % 100 > 0) parts.push(underHundred(n % 100));
  return parts.join(" ");
}

/** Spells a non-negative integer the Indian way: 125000 → "one lakh twenty five thousand". */
export function numberToWordsIndian(n: number): string {
  if (!Number.isInteger(n) || n < 0 || n >= 1e11) throw new RangeError(`cannot spell ${n}`);
  if (n === 0) return "zero";
  const crore = Math.floor(n / 1e7);
  const lakh = Math.floor((n % 1e7) / 1e5);
  const thousand = Math.floor((n % 1e5) / 1e3);
  const rest = n % 1e3;
  const parts: string[] = [];
  if (crore) parts.push(`${crore >= 100 ? underThousand(crore) : underHundred(crore)} crore`);
  if (lakh) parts.push(`${underHundred(lakh)} lakh`);
  if (thousand) parts.push(`${underHundred(thousand)} thousand`);
  if (rest) parts.push(underThousand(rest));
  return parts.join(" ");
}

/** Formats with Indian digit grouping: 125000 → "1,25,000". */
export function formatIndian(n: number): string {
  const s = String(n);
  if (s.length <= 3) return s;
  const last3 = s.slice(-3);
  const head = s.slice(0, -3).replace(/\B(?=(\d{2})+(?!\d))/g, ",");
  return `${head},${last3}`;
}

/** Reads digits one by one, optionally grouping repeats: "4422" → "double four double two". */
export function spellDigits(digits: string, rng: Rng): string {
  const useGroups = rng.chance(0.5);
  const zero = rng.chance(0.2) ? "oh" : "zero";
  const word = (d: string) => (d === "0" ? zero : ONES[Number(d)]!);
  const out: string[] = [];
  for (let i = 0; i < digits.length; ) {
    let run = 1;
    while (useGroups && run < 3 && digits[i + run] === digits[i]) run++;
    const w = word(digits[i]!);
    out.push(run === 3 ? `triple ${w}` : run === 2 ? `double ${w}` : w);
    i += run;
  }
  return out.join(" ");
}

/** Reads digits two at a time, the way phone numbers are often said: "4205" → "forty two oh five". */
export function spellDigitPairs(digits: string): string {
  const out: string[] = [];
  for (let i = 0; i < digits.length; i += 2) {
    const pair = digits.slice(i, i + 2);
    if (pair.length === 1) out.push(ONES[Number(pair)]!);
    else if (pair === "00") out.push("double zero");
    else if (pair[0] === "0") out.push(`oh ${ONES[Number(pair[1])]}`);
    else out.push(underHundred(Number(pair)));
  }
  return out.join(" ");
}

const MONTH_BEFORE = /(january|february|march|april|may|june|july|august|september|october|november|december)\s*$/i;
// One pass, three kinds of number: rupee amounts, PAN-format IDs, and digit runs of 4+ digits (spaces or hyphens allowed).
const NUMBER_RE = /₹\s?(\d{1,3}(?:,\d{2,3})+|\d+)|\b([A-Z]{5}\d{4}[A-Z])\b|\b(\d(?:[ -]?\d){3,})\b/g;

function respellNumbers(text: string, profile: NoiseProfile, rng: Rng, counter: { n: number }): string {
  return text.replace(NUMBER_RE, (match, amount: string | undefined, pan: string | undefined, run: string | undefined, offset: number) => {
    if (amount !== undefined) {
      const value = Number(amount.replace(/,/g, ""));
      if (rng.chance(profile.amountWords)) {
        counter.n++;
        return `${numberToWordsIndian(value)} rupees`;
      }
      if (profile.amountAlt && rng.chance(profile.amountAlt)) {
        return rng.pick([`Rs ${formatIndian(value)}/-`, `INR ${value}`, `${value} rs`]);
      }
      if (profile.amountMixed && rng.chance(profile.amountMixed)) return `${mixedAmount(value)} rupees`;
      if (profile.style === "raw") return `${value} rupees`;
      return rng.pick([`₹${formatIndian(value)}`, `Rs. ${formatIndian(value)}`, `${formatIndian(value)} rupees`]);
    }
    if (pan !== undefined) {
      if (!rng.chance(profile.spokenDigits)) return match;
      counter.n++;
      return `${pan.slice(0, 5).split("").join(" ")} ${spellDigits(pan.slice(5, 9), rng)} ${pan[9]}`;
    }
    if (run !== undefined) {
      // A year after a month name ("12 March 1990") is said as a year, not digit by digit.
      if (MONTH_BEFORE.test(text.slice(0, offset))) return match;
      if (!rng.chance(profile.spokenDigits)) return match;
      counter.n++;
      const digits = run.replace(/[ -]/g, "");
      if (profile.digitPairs && rng.chance(profile.digitPairs)) return spellDigitPairs(digits);
      return spellDigits(digits, rng);
    }
    return match;
  });
}

/** 125450 → "1 lakh 25 thousand 450": digits for each part, Indian scale words between them. */
function mixedAmount(value: number): string {
  const parts: string[] = [];
  const crore = Math.floor(value / 10_000_000);
  const lakh = Math.floor((value % 10_000_000) / 100_000);
  const thousand = Math.floor((value % 100_000) / 1000);
  const rest = value % 1000;
  if (crore) parts.push(`${crore} crore`);
  if (lakh) parts.push(`${lakh} lakh`);
  if (thousand) parts.push(`${thousand} thousand`);
  if (rest || parts.length === 0) parts.push(String(rest));
  return parts.join(" ");
}

const FILLERS_EN = ["uh", "um", "you know", "actually", "basically", "I mean", "so"];
const FILLERS_HI = ["matlab", "acha", "haan", "toh", "na", "dekhiye"];
const DROPPABLE = new Set(["the", "a", "an", "of", "just", "really", "very", "that", "so"]);

function addFiller(text: string, profile: NoiseProfile, rng: Rng): string {
  const words = text.split(" ");
  const filler = profile.hinglish && rng.chance(0.6) ? rng.pick(FILLERS_HI) : rng.pick(FILLERS_EN);
  words.splice(rng.int(0, words.length), 0, filler);
  return words.join(" ");
}

function dropWords(text: string, profile: NoiseProfile, rng: Rng, counter: { n: number }): string {
  return text
    .split(" ")
    .filter((w) => {
      if (!DROPPABLE.has(w.toLowerCase()) || !rng.chance(profile.dropRate)) return true;
      counter.n++;
      return false;
    })
    .join(" ");
}

const NUMBER_WORD = new Set([...ONES, ...TEENS, ...TENS, "oh", "double", "triple", "hundred", "thousand", "lakh", "crore"]);

/** Repeats the segment's first word, as a hesitant speaker does. Never a number word, so no number changes. */
function stutter(text: string): string {
  const [first, ...rest] = text.split(" ");
  if (!first || !/^[A-Za-z']+$/.test(first) || NUMBER_WORD.has(first.toLowerCase())) return text;
  return [first, first === "I" ? "I" : first.toLowerCase(), ...rest].join(" ");
}

function toRawStyle(text: string): string {
  return text.toLowerCase().replace(/[.,!?;:"“”]/g, " ");
}

/** Case kept, punctuation inside the turn removed; only the turn's last mark stays. */
function toFlatStyle(text: string): string {
  return text.replace(/[,;:"“”]/g, " ").replace(/[.!?]+(?=\s+\S)/g, " ");
}

/** Text-message spellings that keep the meaning. Not before an apostrophe, so "you're" stays whole. */
const SMS: Readonly<Record<string, string>> = { you: "u", your: "ur", please: "pls", okay: "ok", because: "coz", thanks: "thx" };
const SMS_RE = /\b(you|your|please|okay|because|thanks)\b(?!['’])/gi;

function smsSpelling(text: string): string {
  return text.replace(SMS_RE, (w) => SMS[w.toLowerCase()]!);
}

export interface NoisyText {
  text: string;
  /** How many noise edits were made; lowers the ASR confidence. */
  edits: number;
}

/** Turns clean segments into one ASR-style transcript line. Evidence segments keep every word. */
export function applyNoise(segs: readonly Seg[], profile: NoiseProfile, rng: Rng): NoisyText {
  const counter = { n: 0 };
  const parts = segs.map((seg) => {
    let text = respellNumbers(seg.text, profile, rng, counter);
    if (!seg.keep) {
      text = dropWords(text, profile, rng, counter);
      if (rng.chance(profile.fillerRate)) {
        text = addFiller(text, profile, rng);
        counter.n++;
      }
    }
    // A repeated word keeps the meaning, so stutters may land in evidence too.
    if (profile.stutterRate && rng.chance(profile.stutterRate)) {
      text = stutter(text);
      counter.n++;
    }
    if (profile.smsRate && rng.chance(profile.smsRate)) {
      const sms = smsSpelling(text);
      if (sms !== text) counter.n++;
      text = sms;
    }
    return text;
  });
  let text = parts.join(" ");
  if (profile.style === "raw") text = toRawStyle(text);
  else if (profile.style === "flat") text = toFlatStyle(text);
  return { text: text.replace(/\s+/g, " ").trim(), edits: counter.n };
}

/** ASR confidence for a turn: high for clean speech, lower as noise edits pile up. */
export function asrConfidence(edits: number, rng: Rng): number {
  const value = 0.86 + rng.next() * 0.12 - edits * 0.03;
  return Math.round(Math.min(0.99, Math.max(0.55, value)) * 100) / 100;
}
