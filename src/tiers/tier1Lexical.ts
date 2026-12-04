import { detectClaims } from "../detectors/claims.ts";
import { digitRuns, numberSpans } from "../normalize/numbers.ts";
import { analyze, tokenize, type Token } from "../normalize/text.ts";
import { BACKGROUND, EXEMPLARS, SEMANTIC_POLICY_IDS, type ExemplarBank, type SemanticPolicyId } from "../policies/exemplars.ts";
import type { Turn } from "../types.ts";

/**
 * Tier 1: a lexical semantic scorer for the policies that need meaning, not patterns (P7, P8).
 *
 * Each sentence an agent says is turned into a character 3–5-gram TF-IDF vector and compared, by cosine,
 * with the exemplar banks in policies/exemplars.ts. Two numbers come out per policy:
 * - pos: similarity to the closest line the policy forbids;
 * - neg: similarity to the closest line that is not this policy's breach: the policy's compliant lines,
 *   ordinary call lines, and the other semantic policies' breaches (so an arrest threat, which the catalog
 *   files under P8, is not also counted as P7).
 * The margin pos − neg places the sentence in one of three bands, with thresholds tuned on family A only:
 * - violation (margin ≥ hi): a high-severity finding, raised on the turn;
 * - ambiguous (between): tier 2 judges it if a key is set, otherwise the call goes to NEEDS_REVIEW;
 * - clean (margin ≤ lo, or pos too low to mean anything), except that a near tie with a strong resemblance
 *   to a forbidden line is ambiguous, never clean.
 * Character n-grams tolerate ASR spelling noise and Hinglish spelling variation; they do not understand
 * negation, which is why negated forms sit in the negative banks and close calls go to the ambiguous band.
 * A policy may also have a gate: a deterministic test a sentence must pass before its score counts. P8's gate
 * asks for a claim of a kind its rule names (detectors/claims.ts), because resemblance alone follows the topic:
 * "the processing fee is up to 2%" is close to "I'll waive the processing fee" but promises nothing.
 * The scorer is a pure function of its input, so its output is identical across runs and concurrency (I3).
 */

const N_MIN = 3;
const N_MAX = 5;
/** Sentences shorter than this are merged into a neighbour: a two-word fragment ("you know") matches anything by chance. */
const MIN_UNIT_WORDS = 4;
/** A sentence longer than this is scored in overlapping windows, so raw ASR with no punctuation is not one diluted blob. */
const MAX_UNIT_WORDS = 16;
const WINDOW_WORDS = 12;
const WINDOW_STRIDE = 6;
/** Hesitation sounds carry no meaning; they are left out of the vectors (but stay inside quotes, which are exact substrings). */
const DISFLUENCIES = new Set(["um", "umm", "uh", "uhh", "uhm", "hmm", "er", "erm", "ah"]);
/** A dot after these is an abbreviation ("Rs. 5,000", "Mr. Rao"), not the end of a sentence. */
const ABBREVIATIONS = new Set(["rs", "mr", "mrs", "ms", "dr", "no", "st", "sr", "jr", "vs", "etc"]);

export interface Tier1Thresholds {
  /** Margin at or above which a sentence is a violation. */
  hi: number;
  /** Margin at or below which a sentence is clean. */
  lo: number;
  /** Below this positive similarity a sentence is clean whatever its margin: it resembles nothing the rule forbids. */
  minPos: number;
  /**
   * Near-tie rule. A sentence at least this close to a forbidden line is never cleared by a compliant line that is
   * only slightly closer (margin within tieGap of zero): "we will inform your employer" and "we will never contact
   * your employer" are near-ties in character n-grams, and only a reader can tell them apart. Such a sentence is
   * ambiguous, so it goes to tier 2 or review.
   */
  strongPos: number;
  tieGap: number;
}

/**
 * Chosen by grid search on family A dev seeds (42 × 2,000, 7 × 10,000, 123 × 10,000 calls); family B is never
 * used for tuning. The rule: no false FAIL on a clean call, then as few missed violations as the review load
 * allows. On that set, call level:
 * - P7: of 1,001 violating calls, 677 FAIL, 192 review, 132 missed; of 20,999 others, 0 FAIL, 95 review.
 * - P8: of 1,003 violating calls, 863 FAIL, 37 review, 103 missed; of 20,997 others, 0 FAIL, 201 review.
 * The near-tie rule (strongPos 0.3, tieGap 0.05) was added after a hand-written fixture showed the policy's own
 * example passing; its values are set by reasoning, not by search, and it changes no outcome on the dev set.
 * tests/unit/tier1.test.ts guards these on a smaller dev sample.
 */
export const DEFAULT_THRESHOLDS: Readonly<Record<SemanticPolicyId, Tier1Thresholds>> = {
  P7: { hi: 0.125, lo: 0.025, minPos: 0.175, strongPos: 0.3, tieGap: 0.05 },
  P8: { hi: 0.125, lo: 0.025, minPos: 0.2, strongPos: 0.3, tieGap: 0.05 },
};

/**
 * A policy's gate. Given an agent turn's text, it returns a test for one scoring unit, as a character range
 * [start, end) of that text: true lets the unit's score count, false makes the unit clean for that policy.
 */
export type UnitGate = (text: string) => (start: number, end: number) => boolean;

/** P8's gate: the unit must contain a claim the rule names (certainty, returns, a waiver, a consequence, urgency). */
export const claimGate: UnitGate = (text) => {
  const view = analyze(text);
  const spans = detectClaims(view).map((m) => [view.tokens[m.from]!.start, view.tokens[m.to]!.end] as const);
  return (start, end) => spans.some(([a, b]) => a < end && b > start);
};

export const DEFAULT_GATES: Readonly<Partial<Record<SemanticPolicyId, UnitGate>>> = { P8: claimGate };

export interface PolicyScore {
  pos: number;
  neg: number;
  margin: number;
}

export type Tier1Decision = "violation" | "ambiguous" | "clean";

export interface Tier1Hit {
  policyId: SemanticPolicyId;
  decision: Exclude<Tier1Decision, "clean">;
  turnIndex: number;
  /** The scored sentence or window, exactly as it appears in the turn. */
  quote: string;
  score: PolicyScore;
}

/**
 * The words that go into vectors. Hesitation sounds are dropped, and every number, written or spoken
 * ("4242", "double four one three", "twelve thousand"), becomes one "0" word: digits say nothing about
 * threats or false promises, and spoken digits ("double", "one") would otherwise match ordinary words.
 */
function contentTokens(text: string): Token[] {
  const words = tokenize(text).filter((t) => !DISFLUENCIES.has(t.w));
  const numeric = new Map<number, number>();
  for (const r of digitRuns(words)) numeric.set(r.from, Math.max(numeric.get(r.from) ?? r.to, r.to));
  for (const s of numberSpans(words)) numeric.set(s.from, Math.max(numeric.get(s.from) ?? s.to, s.to));
  const out: Token[] = [];
  for (let i = 0; i < words.length; i++) {
    const end = numeric.get(i);
    if (end === undefined) {
      out.push(words[i]!);
      continue;
    }
    const start = words[i]!.start;
    const stop = words[end]!.end;
    out.push({ raw: text.slice(start, stop), w: "0", start, end: stop });
    i = end;
  }
  return out;
}

/**
 * Each character of the normalized text becomes a 6-bit symbol, so an n-gram (n ≤ 5) packs into one small
 * integer key instead of a substring: scoring then allocates no strings. Letters, digits and the word
 * separator get their own symbols; anything else (accents, other scripts) shares the remaining 26, which is
 * harmless in romanized transcripts.
 */
function symbol(code: number): number {
  if (code >= 97 && code <= 122) return code - 96; // a-z → 1..26
  if (code >= 48 && code <= 57) return 27; // every digit is the same symbol: numbers carry no meaning here
  if (code === 32) return 37;
  return 38 + (code % 26);
}

/**
 * A turn as one symbol sequence, " w0 w1 … wn ": canonical lowercase words (Hinglish variants unified),
 * one separator before and after each. starts[i] is where word i begins; a word range [a, b] is the slice
 * [starts[a] - 1, ends[b] + 1), separators included.
 */
interface SymbolText {
  sym: Uint8Array;
  starts: number[];
  ends: number[];
}

function symbolText(tokens: readonly Token[]): SymbolText {
  let len = 1;
  for (const t of tokens) len += t.w.length + 1;
  const sym = new Uint8Array(len);
  const starts: number[] = [];
  const ends: number[] = [];
  let k = 0;
  sym[k++] = 37;
  for (const t of tokens) {
    starts.push(k);
    for (let c = 0; c < t.w.length; c++) sym[k++] = symbol(t.w.charCodeAt(c));
    ends.push(k);
    sym[k++] = 37;
  }
  return { sym, starts, ends };
}

/**
 * The 3-, 4- and 5-gram keys of sym[from, to), sorted, repeats kept (so runs give term counts). Symbols are never 0, so a 3-gram key is below 2^18,
 * a 4-gram key in [2^18, 2^24) and a 5-gram key in [2^24, 2^30): the sizes cannot collide, and every key
 * stays a small integer, which V8 hashes fastest.
 */
function ngramKeys(sym: Uint8Array, from: number, to: number): Int32Array {
  const keys = new Int32Array(Math.max(0, 3 * (to - from)));
  let n = 0;
  for (let i = from; i + N_MIN <= to; i++) {
    let key = (sym[i]! << 12) | (sym[i + 1]! << 6) | sym[i + 2]!;
    keys[n++] = key;
    if (i + 4 > to) continue;
    key = (key << 6) | sym[i + 3]!;
    keys[n++] = key;
    if (i + N_MAX > to) continue;
    keys[n++] = (key << 6) | sym[i + 4]!;
  }
  return keys.subarray(0, n).sort();
}

/** Calls f(key, count) for each distinct key of a sorted key array, in ascending key order. */
function forEachCount(sorted: Int32Array, f: (key: number, tf: number) => void): void {
  for (let i = 0; i < sorted.length; ) {
    const key = sorted[i]!;
    let j = i + 1;
    while (j < sorted.length && sorted[j] === key) j++;
    f(key, j - i);
    i = j;
  }
}

/**
 * Splits a turn into scoring units, as inclusive token ranges: sentences, with short ones merged into a
 * neighbour and long ones cut into overlapping word windows.
 */
export function scoringUnits(text: string, tokens: readonly Token[]): Array<[from: number, to: number]> {
  if (tokens.length === 0) return [];
  const sentences: Array<[number, number]> = [];
  let start = 0;
  for (let i = 1; i < tokens.length; i++) {
    const gap = text.slice(tokens[i - 1]!.end, tokens[i]!.start);
    if (!/[.!?]/.test(gap)) continue;
    if (/^\.\s*$/.test(gap) && ABBREVIATIONS.has(tokens[i - 1]!.w)) continue;
    sentences.push([start, i - 1]);
    start = i;
  }
  sentences.push([start, tokens.length - 1]);

  const merged: Array<[number, number]> = [];
  for (const s of sentences) {
    const prev = merged.at(-1);
    if (prev && prev[1] - prev[0] + 1 < MIN_UNIT_WORDS) prev[1] = s[1];
    else merged.push([s[0], s[1]]);
  }
  const last = merged.at(-1)!;
  if (merged.length > 1 && last[1] - last[0] + 1 < MIN_UNIT_WORDS) {
    merged.pop();
    merged.at(-1)![1] = last[1];
  }

  const units: Array<[number, number]> = [];
  for (const [from, to] of merged) {
    if (to - from + 1 <= MAX_UNIT_WORDS) {
      units.push([from, to]);
      continue;
    }
    for (let a = from; ; a += WINDOW_STRIDE) {
      const b = Math.min(a + WINDOW_WORDS - 1, to);
      units.push([a, b]);
      if (b === to) break;
    }
  }
  return units;
}

export class LexicalScorer {
  /** IDF of an n-gram no exemplar contains: the rarest possible. */
  private readonly unseenIdf: number;
  /**
   * Inverted index, flattened into typed arrays: n-gram key → posting id; posting id → its IDF and a slice
   * [start, start + len) of (exemplar, weight) pairs, the weight being the n-gram's in that unit-length exemplar vector.
   */
  private readonly index = new Map<number, number>();
  private readonly pIdf: Float64Array;
  private readonly pStart: Int32Array;
  private readonly pLen: Int32Array;
  private readonly pDoc: Int32Array;
  private readonly pWeight: Float64Array;
  private readonly sims: Float64Array;
  /** Per policy, the exemplars on each side. */
  private readonly sides: Record<SemanticPolicyId, { pos: number[]; neg: number[] }>;
  readonly thresholds: Readonly<Record<SemanticPolicyId, Tier1Thresholds>>;
  readonly gates: Readonly<Partial<Record<SemanticPolicyId, UnitGate>>>;

  constructor(
    exemplars: Readonly<Record<SemanticPolicyId, ExemplarBank>> = EXEMPLARS,
    background: readonly string[] = BACKGROUND,
    thresholds: Readonly<Record<SemanticPolicyId, Tier1Thresholds>> = DEFAULT_THRESHOLDS,
    gates: Readonly<Partial<Record<SemanticPolicyId, UnitGate>>> = DEFAULT_GATES,
  ) {
    this.thresholds = thresholds;
    this.gates = gates;
    const texts: string[] = [];
    const add = (list: readonly string[]): number[] => list.map((t) => texts.push(t) - 1);
    const own = SEMANTIC_POLICY_IDS.map((p) => ({ p, pos: add(exemplars[p].positive), neg: add(exemplars[p].negative) }));
    const bg = add(background);
    this.sides = {} as LexicalScorer["sides"];
    for (const { p, pos, neg } of own) {
      const rivals = own.filter((o) => o.p !== p).flatMap((o) => o.pos);
      this.sides[p] = { pos, neg: [...neg, ...bg, ...rivals] };
    }
    this.sims = new Float64Array(texts.length);

    const counts = texts.map((t) => {
      const { sym } = symbolText(contentTokens(t));
      const c = new Map<number, number>();
      forEachCount(ngramKeys(sym, 0, sym.length), (g, tf) => c.set(g, tf));
      return c;
    });
    const df = new Map<number, number>();
    for (const c of counts) for (const g of c.keys()) df.set(g, (df.get(g) ?? 0) + 1);
    const idf = (g: number): number => Math.log((1 + texts.length) / (1 + df.get(g)!)) + 1;
    this.unseenIdf = Math.log(1 + texts.length) + 1;

    const lists = new Map<number, Array<{ doc: number; w: number }>>();
    counts.forEach((c, doc) => {
      let norm = 0;
      for (const [g, tf] of c) norm += ((1 + Math.log(tf)) * idf(g)) ** 2;
      norm = Math.sqrt(norm);
      for (const [g, tf] of c) {
        let list = lists.get(g);
        if (!list) lists.set(g, (list = []));
        list.push({ doc, w: ((1 + Math.log(tf)) * idf(g)) / norm });
      }
    });
    const total = [...lists.values()].reduce((n, l) => n + l.length, 0);
    this.pIdf = new Float64Array(lists.size);
    this.pStart = new Int32Array(lists.size);
    this.pLen = new Int32Array(lists.size);
    this.pDoc = new Int32Array(total);
    this.pWeight = new Float64Array(total);
    let id = 0;
    let at = 0;
    for (const [g, list] of lists) {
      this.index.set(g, id);
      this.pIdf[id] = idf(g);
      this.pStart[id] = at;
      this.pLen[id] = list.length;
      for (const { doc, w } of list) {
        this.pDoc[at] = doc;
        this.pWeight[at++] = w;
      }
      id++;
    }
  }

  /** Scores the symbols sym[from, to) against every policy's banks. */
  private scoreRange(sym: Uint8Array, from: number, to: number): Record<SemanticPolicyId, PolicyScore> {
    const { sims, index, pIdf, pStart, pLen, pDoc, pWeight } = this;
    sims.fill(0);
    let norm = 0;
    const keys = ngramKeys(sym, from, to);
    for (let i = 0; i < keys.length; ) {
      const g = keys[i]!;
      let j = i + 1;
      while (j < keys.length && keys[j] === g) j++;
      const tf = j - i;
      i = j;
      const id = index.get(g);
      const w = (tf === 1 ? 1 : 1 + Math.log(tf)) * (id === undefined ? this.unseenIdf : pIdf[id]!);
      norm += w * w;
      if (id === undefined) continue;
      const end = pStart[id]! + pLen[id]!;
      for (let k = pStart[id]!; k < end; k++) sims[pDoc[k]!]! += w * pWeight[k]!;
    }
    norm = Math.sqrt(norm);
    const out = {} as Record<SemanticPolicyId, PolicyScore>;
    for (const policy of SEMANTIC_POLICY_IDS) {
      const { pos: posDocs, neg: negDocs } = this.sides[policy];
      let pos = 0;
      let neg = 0;
      for (const d of posDocs) pos = Math.max(pos, sims[d]!);
      for (const d of negDocs) neg = Math.max(neg, sims[d]!);
      if (norm > 0) {
        pos /= norm;
        neg /= norm;
      }
      out[policy] = { pos, neg, margin: pos - neg };
    }
    return out;
  }

  /** Scores free text as one unit (no sentence split). Used by tests and the tuning script. */
  scoreText(text: string): Record<SemanticPolicyId, PolicyScore> {
    const { sym } = symbolText(contentTokens(text));
    return this.scoreRange(sym, 0, sym.length);
  }

  decide(policy: SemanticPolicyId, score: PolicyScore): Tier1Decision {
    const t = this.thresholds[policy];
    if (score.pos >= t.minPos && score.margin > t.lo) return score.margin >= t.hi ? "violation" : "ambiguous";
    if (score.pos >= t.strongPos && score.margin > -t.tieGap) return "ambiguous";
    return "clean";
  }

  /**
   * Every scoring unit of an agent's speech turn with its scores, and where it sits in the turn's text: the quote is
   * text.slice(start, end). Other speakers and system events have none. Gates are not applied here.
   */
  unitScores(turn: Turn): Array<{ quote: string; start: number; end: number; scores: Record<SemanticPolicyId, PolicyScore> }> {
    if (turn.speaker !== "agent") return [];
    const tokens = contentTokens(turn.text);
    const st = symbolText(tokens);
    return scoringUnits(turn.text, tokens).map(([from, to]) => {
      const start = tokens[from]!.start;
      const end = tokens[to]!.end;
      return { quote: turn.text.slice(start, end), start, end, scores: this.scoreRange(st.sym, st.starts[from]! - 1, st.ends[to]! + 1) };
    });
  }

  /**
   * Scores an agent's speech turn. Returns at most one hit per policy: the unit with the strongest decision
   * (violation over ambiguous), and among those the highest margin. A unit its policy's gate turns down is clean.
   * Other speakers and system events score nothing.
   */
  scoreTurn(turn: Turn, policies: readonly SemanticPolicyId[] = SEMANTIC_POLICY_IDS): Tier1Hit[] {
    if (policies.length === 0 || turn.speaker !== "agent") return [];
    const best = new Map<SemanticPolicyId, Tier1Hit>();
    /** Each gate is built for this turn the first time a unit needs it: most turns score clean and never pay for one. */
    const gateFor = new Map<SemanticPolicyId, (start: number, end: number) => boolean>();
    const text = turn.text;
    for (const { quote, start, end, scores } of this.unitScores(turn)) {
      for (const policy of policies) {
        const score = scores[policy];
        const decision = this.decide(policy, score);
        if (decision === "clean") continue;
        const gate = this.gates[policy];
        if (gate) {
          let admits = gateFor.get(policy);
          if (!admits) gateFor.set(policy, (admits = gate(text)));
          if (!admits(start, end)) continue;
        }
        const prev = best.get(policy);
        const better =
          !prev || (decision === "violation" && prev.decision === "ambiguous") || (decision === prev.decision && score.margin > prev.score.margin);
        if (better) best.set(policy, { policyId: policy, decision, turnIndex: turn.i, quote, score });
      }
    }
    return policies.flatMap((p) => best.get(p) ?? []);
  }
}

let shared: LexicalScorer | undefined;

/** The scorer built from the shipped exemplar banks and thresholds. Built once, on first use. */
export function defaultScorer(): LexicalScorer {
  shared ??= new LexicalScorer();
  return shared;
}
