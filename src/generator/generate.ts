import { closeSync, mkdirSync, openSync, writeSync } from "node:fs";
import { join } from "node:path";
import { CallSchema, LABEL_KINDS, LabelSchema, POLICY_IDS, type Call, type Label, type LabelKind, type Turn } from "../types.ts";
import { buildFamilyA, type CallSpec, type Scenario } from "./familyA.ts";
import { buildFamilyB } from "./familyB.ts";
import { buildFamilyC } from "./familyC.ts";
import { buildFamilyD, pickNoiseProfileD } from "./familyD.ts";
import { applyNoise, asrConfidence, pickNoiseProfile, pickNoiseProfileB, pickNoiseProfileC, type NoiseProfile } from "./noise.ts";
import { createRng, deriveSeed, type Rng } from "./rng.ts";
import { formatWithOffset } from "./time.ts";

/**
 * A is the development set the detectors were first tuned on. B was held out until the R1–R5 fix round used its
 * errors, so it is a development set too now. C was the held-out set written after that round froze the detectors.
 * D is the held-out set for R8, written before R8 looked at family C's errors. FAMILIES are the families the
 * built-in sample and the bench mix by default; ALL_FAMILIES adds D, which is audited only when asked for.
 */
export const FAMILIES = ["A", "B", "C"] as const;
export const ALL_FAMILIES = ["A", "B", "C", "D"] as const;
export type Family = (typeof ALL_FAMILIES)[number];

/** How each family's scores are reported. */
export const FAMILY_SET_NAMES: Readonly<Record<Family, string>> = {
  A: "family A (development)",
  B: "family B (development since R1)",
  C: "family C (held-out)",
  D: "family D (held-out, R8)",
};

/** Splits n calls over the families as evenly as integers allow; the first families get the remainder. */
export function splitAcrossFamilies(n: number): Record<(typeof FAMILIES)[number], number> {
  const base = Math.floor(n / FAMILIES.length);
  const extra = n - base * FAMILIES.length;
  return Object.fromEntries(FAMILIES.map((f, i) => [f, base + (i < extra ? 1 : 0)])) as Record<(typeof FAMILIES)[number], number>;
}

/** Share of each call kind in a dataset. */
export const DEFAULT_MIX: Readonly<Record<LabelKind, number>> = { clean: 0.6, single: 0.25, multi: 0.05, near_miss: 0.1 };

/** The dialer stamps startedAt in IST, whatever the customer's own time zone is. */
const DIALER_OFFSET_MINUTES = 330;
const FAMILY_SALT: Record<Family, number> = { A: 0xa, B: 0xb, C: 0xc, D: 0xd };
const BUILDERS: Record<Family, (rng: Rng, spec: CallSpec) => Scenario> = { A: buildFamilyA, B: buildFamilyB, C: buildFamilyC, D: buildFamilyD };
const NOISE: Record<Family, (rng: Rng, hinglish: boolean) => NoiseProfile> = { A: pickNoiseProfile, B: pickNoiseProfileB, C: pickNoiseProfileC, D: pickNoiseProfileD };
/** Chance the next speaker barges in before a turn ends. Family A has none, and draws no random number for it. */
const BARGE_IN: Record<Family, number> = { A: 0, B: 0.15, C: 0.1, D: 0.12 };
const PLAN_SALT = 0x91a4;

export interface GenerateOptions {
  n: number;
  seed: number;
  family: Family;
  mix?: Readonly<Record<LabelKind, number>>;
}

export interface GeneratedCall {
  call: Call;
  label: Label;
}

/** Splits n into kinds by the largest-remainder method, so the counts follow the mix as closely as integers allow. */
export function allocate(n: number, mix: Readonly<Record<LabelKind, number>> = DEFAULT_MIX): Record<LabelKind, number> {
  const total = LABEL_KINDS.reduce((sum, k) => sum + mix[k], 0);
  const exact = LABEL_KINDS.map((k) => (n * mix[k]) / total);
  const counts = exact.map(Math.floor);
  const byRemainder = LABEL_KINDS.map((_, idx) => idx).sort((a, b) => exact[b]! - counts[b]! - (exact[a]! - counts[a]!) || a - b);
  const leftover = n - counts.reduce((a, b) => a + b, 0);
  for (let k = 0; k < leftover; k++) counts[byRemainder[k]!]!++;
  return Object.fromEntries(LABEL_KINDS.map((k, idx) => [k, counts[idx]!])) as Record<LabelKind, number>;
}

/**
 * Decides, up front, what every call in the dataset will contain. Single-violation and near-miss calls
 * cycle through the eight policies, so each policy gets an equal share of positives and traps.
 */
export function planSpecs(opts: GenerateOptions): CallSpec[] {
  const rng = createRng(deriveSeed(opts.seed, FAMILY_SALT[opts.family], PLAN_SALT));
  const counts = allocate(opts.n, opts.mix);
  const kinds = rng.shuffle(LABEL_KINDS.flatMap((kind) => Array.from({ length: counts[kind] }, () => kind)));
  const singleOrder = rng.shuffle(POLICY_IDS);
  const nearOrder = rng.shuffle(POLICY_IDS);
  let singles = 0;
  let nears = 0;
  return kinds.map((kind): CallSpec => {
    switch (kind) {
      case "clean":
        return { kind, violate: [], nearMiss: [] };
      case "single":
        return { kind, violate: [singleOrder[singles++ % POLICY_IDS.length]!], nearMiss: [] };
      case "multi":
        return { kind, violate: rng.shuffle(POLICY_IDS).slice(0, rng.chance(0.7) ? 2 : 3).sort(), nearMiss: [] };
      case "near_miss":
        return { kind, violate: [], nearMiss: [nearOrder[nears++ % POLICY_IDS.length]!] };
    }
  });
}

function render(callId: string, family: Family, spec: CallSpec, scenario: Scenario, rng: Rng): GeneratedCall {
  const profile = NOISE[family](rng, scenario.hinglish);
  let clock = rng.int(300, 1500);
  const turns: Turn[] = scenario.turns.map((draft, i): Turn => {
    if (draft.speaker === "system") {
      clock += rng.int(200, 800);
      return { i, speaker: "system", event: "tool_result", name: draft.name, result: draft.result };
    }
    const { text, edits } = applyNoise(draft.segs, profile, rng);
    const tStartMs = clock;
    const tEndMs = tStartMs + text.split(" ").length * rng.int(300, 420) + rng.int(200, 600);
    // Families B and C: the next speaker sometimes barges in before this turn ends (starts still never go backwards).
    clock = BARGE_IN[family] > 0 && rng.chance(BARGE_IN[family]) ? tEndMs - rng.int(100, 400) : tEndMs + rng.int(250, 1200);
    return { i, speaker: draft.speaker, text, tStartMs, tEndMs, asrConfidence: asrConfidence(edits, rng) };
  });

  const call: Call = {
    callId,
    startedAt: scenario.startedAt ?? formatWithOffset(scenario.startInstantMs, DIALER_OFFSET_MINUTES),
    customerTimezone: scenario.customerTimezone,
    campaign: scenario.campaign,
    endedBy: scenario.endedBy,
    turns,
  };
  const tags = [...scenario.tags, ...(profile.style === "formatted" ? [] : [`asr_${profile.style}`])].sort();
  const label: Label = {
    callId,
    family,
    kind: spec.kind,
    violations: scenario.violations.map(({ policyId, turnIndex }) => ({ policyId, turnIndex })),
    nearMissOf: [...spec.nearMiss],
    tags,
  };
  return { call, label };
}

/**
 * Yields the dataset one call at a time. Call i has its own random stream, derived from (seed, family, i),
 * so the same options always give the same calls in the same order.
 */
export function* generateCalls(opts: GenerateOptions): Generator<GeneratedCall> {
  const specs = planSpecs(opts);
  for (let idx = 0; idx < specs.length; idx++) {
    const rng = createRng(deriveSeed(opts.seed, FAMILY_SALT[opts.family], idx + 1));
    const spec = specs[idx]!;
    const scenario = BUILDERS[opts.family](rng, spec);
    const callId = `${opts.family}${opts.seed}-${String(idx + 1).padStart(6, "0")}`;
    yield render(callId, opts.family, spec, scenario, rng);
  }
}

export interface DatasetSummary {
  callsPath: string;
  labelsPath: string;
  n: number;
  counts: Record<LabelKind, number>;
  ms: number;
}

/**
 * Writes calls.jsonl and labels.jsonl into outDir. Every call and label is checked against its schema
 * before it is written, so the generator can never hand the auditor input that breaks the documented format.
 */
export function writeDataset(opts: GenerateOptions, outDir: string): DatasetSummary {
  const started = performance.now();
  mkdirSync(outDir, { recursive: true });
  const callsPath = join(outDir, "calls.jsonl");
  const labelsPath = join(outDir, "labels.jsonl");
  const counts = Object.fromEntries(LABEL_KINDS.map((k) => [k, 0])) as Record<LabelKind, number>;
  const callsFd = openSync(callsPath, "w");
  const labelsFd = openSync(labelsPath, "w");
  try {
    let calls: string[] = [];
    let labels: string[] = [];
    const flush = () => {
      writeSync(callsFd, calls.join(""));
      writeSync(labelsFd, labels.join(""));
      calls = [];
      labels = [];
    };
    for (const { call, label } of generateCalls(opts)) {
      calls.push(JSON.stringify(CallSchema.parse(call)) + "\n");
      labels.push(JSON.stringify(LabelSchema.parse(label)) + "\n");
      counts[label.kind]++;
      if (calls.length >= 1000) flush();
    }
    flush();
  } finally {
    closeSync(callsFd);
    closeSync(labelsFd);
  }
  return { callsPath, labelsPath, n: opts.n, counts, ms: performance.now() - started };
}
