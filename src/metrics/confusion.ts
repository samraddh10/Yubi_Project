import { readFileSync } from "node:fs";
import { z } from "zod";
import { POLICY_IDS, PolicyIdSchema, type PolicyId, type Verdict } from "../types.ts";
import { f1, rate, type Rate } from "./wilson.ts";

/**
 * Accuracy against ground truth, at the call level. Labels are joined to verdicts after the audit has
 * finished, so the auditor never sees them (I7).
 *
 * For each policy, a call is a positive when its label lists a violation of that policy, and is caught
 * when the verdict has a high-severity finding for it (which makes the call FAIL). A medium or low finding
 * for the policy means the call went to a human instead: that is counted apart, as "flagged", never as caught.
 */

/** Ground truth for one call. Accepts the generator's labels.jsonl and the fixtures' adversarial.labels.jsonl. */
export const TruthSchema = z.object({
  callId: z.string().min(1),
  violations: z.array(z.object({ policyId: PolicyIdSchema, turnIndex: z.number().int().nonnegative().nullable() })),
  nearMissOf: z.array(PolicyIdSchema).default([]),
  tags: z.array(z.string()).default([]),
});
export type Truth = z.infer<typeof TruthSchema>;

/** Reads a labels file (JSONL). A bad line is an error: wrong labels would make every number wrong. */
export function readTruths(path: string): Map<string, Truth> {
  const truths = new Map<string, Truth>();
  readFileSync(path, "utf8")
    .split("\n")
    .forEach((line, idx) => {
      if (line.trim() === "") return;
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        throw new Error(`${path}:${idx + 1}: not JSON`);
      }
      const result = TruthSchema.safeParse(parsed);
      if (!result.success) throw new Error(`${path}:${idx + 1}: not a label: ${result.error.issues[0]?.message ?? "invalid"}`);
      if (truths.has(result.data.callId)) throw new Error(`${path}:${idx + 1}: callId ${result.data.callId} labelled twice`);
      truths.set(result.data.callId, result.data);
    });
  return truths;
}

type VerdictCounts = { PASS: number; FAIL: number; NEEDS_REVIEW: number };

export interface PolicyEval {
  policyId: PolicyId;
  /** Calls whose label has this policy violated, and calls whose label does not. */
  positives: number;
  negatives: number;
  tp: number;
  fp: number;
  fn: number;
  tn: number;
  precision: Rate;
  recall: Rate;
  f1: number;
  /** Positives with any finding for the policy, FAIL or sent to review: what reaches a human or a block. */
  flaggedRecall: Rate;
  /** Of the caught positives, those whose finding sits on a labelled turn (P6, a call-level policy, always does). */
  evidenceTurn: Rate;
  /** Compliant calls built to look like a violation of this policy: how many FAILed on it, how many went to review for it. */
  nearMiss: { calls: number; fail: number; review: number };
}

export interface TagEval {
  /** Violating calls with this tag, and the share of their (call, policy) violations caught. */
  violatingCalls: number;
  recall: Rate;
  /** Compliant calls with this tag, and the share that FAILed. */
  compliantCalls: number;
  falseAlarms: Rate;
}

export interface SetEval {
  name: string;
  /** Labelled calls that got a verdict. */
  calls: number;
  /** Labelled calls with no verdict (sent to the DLQ). */
  noVerdict: number;
  /** Verdicts with no label in this set (other sets, or unlabelled input) are simply not counted here. */
  verdicts: { violating: VerdictCounts; compliant: VerdictCounts };
  callLevel: {
    /** Violating calls that PASSed: the misses nobody will look at. */
    missedViolations: Rate;
    /** Compliant calls that FAILed. */
    falseAlarms: Rate;
    /** Calls sent to a human. */
    reviewRate: Rate;
  };
  policies: PolicyEval[];
  /** Pooled over all policies (each (call, policy) pair counts once). */
  micro: { precision: Rate; recall: Rate; f1: number };
  byTag: Record<string, TagEval>;
}

export interface LabelledSet {
  name: string;
  truths: ReadonlyMap<string, Truth>;
}

function emptyCounts(): VerdictCounts {
  return { PASS: 0, FAIL: 0, NEEDS_REVIEW: 0 };
}

/** Policies with a high finding (caught) and with any finding (flagged), per verdict. */
function predicted(v: Verdict): { caught: Set<PolicyId>; flagged: Set<PolicyId>; turns: Map<PolicyId, Set<number | null>> } {
  const caught = new Set<PolicyId>();
  const flagged = new Set<PolicyId>();
  const turns = new Map<PolicyId, Set<number | null>>();
  for (const f of v.findings) {
    flagged.add(f.policyId);
    if (f.severity !== "high") continue;
    caught.add(f.policyId);
    if (!turns.has(f.policyId)) turns.set(f.policyId, new Set());
    turns.get(f.policyId)!.add(f.turnIndex);
  }
  return { caught, flagged, turns };
}

export function evaluateSet(set: LabelledSet, verdicts: readonly Verdict[]): SetEval {
  const byId = new Map<string, Verdict>();
  for (const v of verdicts) if (set.truths.has(v.callId)) byId.set(v.callId, v);

  const counts = Object.fromEntries(
    POLICY_IDS.map((p) => [p, { positives: 0, negatives: 0, tp: 0, fp: 0, fn: 0, tn: 0, flagged: 0, evidenceOk: 0, nm: { calls: 0, fail: 0, review: 0 } }]),
  ) as Record<PolicyId, { positives: number; negatives: number; tp: number; fp: number; fn: number; tn: number; flagged: number; evidenceOk: number; nm: PolicyEval["nearMiss"] }>;
  const verdictCounts = { violating: emptyCounts(), compliant: emptyCounts() };
  const tags = new Map<string, { violatingCalls: number; pos: number; tp: number; compliantCalls: number; fail: number }>();
  let noVerdict = 0;

  for (const [callId, truth] of set.truths) {
    const verdict = byId.get(callId);
    if (!verdict) {
      noVerdict++;
      continue;
    }
    const truthPolicies = new Map<PolicyId, Set<number | null>>();
    for (const t of truth.violations) {
      if (!truthPolicies.has(t.policyId)) truthPolicies.set(t.policyId, new Set());
      truthPolicies.get(t.policyId)!.add(t.turnIndex);
    }
    const violating = truthPolicies.size > 0;
    verdictCounts[violating ? "violating" : "compliant"][verdict.verdict]++;
    const pred = predicted(verdict);
    let tagTp = 0;

    for (const p of POLICY_IDS) {
      const c = counts[p];
      const positive = truthPolicies.has(p);
      const caught = pred.caught.has(p);
      if (positive) {
        c.positives++;
        if (caught) {
          c.tp++;
          tagTp++;
          const labelled = truthPolicies.get(p)!;
          if ([...pred.turns.get(p)!].some((t) => labelled.has(t))) c.evidenceOk++;
        } else c.fn++;
        if (pred.flagged.has(p)) c.flagged++;
      } else {
        c.negatives++;
        if (caught) c.fp++;
        else c.tn++;
      }
      if (truth.nearMissOf.includes(p)) {
        c.nm.calls++;
        if (caught) c.nm.fail++;
        else if (pred.flagged.has(p)) c.nm.review++;
      }
    }

    for (const tag of truth.tags) {
      if (!tags.has(tag)) tags.set(tag, { violatingCalls: 0, pos: 0, tp: 0, compliantCalls: 0, fail: 0 });
      const t = tags.get(tag)!;
      if (violating) {
        t.violatingCalls++;
        t.pos += truthPolicies.size;
        t.tp += tagTp;
      } else {
        t.compliantCalls++;
        if (verdict.verdict === "FAIL") t.fail++;
      }
    }
  }

  const policies: PolicyEval[] = POLICY_IDS.map((p) => {
    const c = counts[p];
    const precision = rate(c.tp, c.tp + c.fp);
    const recall = rate(c.tp, c.positives);
    return {
      policyId: p,
      positives: c.positives,
      negatives: c.negatives,
      tp: c.tp,
      fp: c.fp,
      fn: c.fn,
      tn: c.tn,
      precision,
      recall,
      f1: f1(precision.value, recall.value),
      flaggedRecall: rate(c.flagged, c.positives),
      evidenceTurn: rate(c.evidenceOk, c.tp),
      nearMiss: c.nm,
    };
  });
  const sum = (key: "tp" | "fp" | "positives") => policies.reduce((s, p) => s + p[key], 0);
  const microPrecision = rate(sum("tp"), sum("tp") + sum("fp"));
  const microRecall = rate(sum("tp"), sum("positives"));
  const violatingTotal = verdictCounts.violating.PASS + verdictCounts.violating.FAIL + verdictCounts.violating.NEEDS_REVIEW;
  const compliantTotal = verdictCounts.compliant.PASS + verdictCounts.compliant.FAIL + verdictCounts.compliant.NEEDS_REVIEW;
  const calls = violatingTotal + compliantTotal;

  return {
    name: set.name,
    calls,
    noVerdict,
    verdicts: verdictCounts,
    callLevel: {
      missedViolations: rate(verdictCounts.violating.PASS, violatingTotal),
      falseAlarms: rate(verdictCounts.compliant.FAIL, compliantTotal),
      reviewRate: rate(verdictCounts.violating.NEEDS_REVIEW + verdictCounts.compliant.NEEDS_REVIEW, calls),
    },
    policies,
    micro: { precision: microPrecision, recall: microRecall, f1: f1(microPrecision.value, microRecall.value) },
    byTag: Object.fromEntries(
      [...tags.entries()]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([tag, t]) => [tag, { violatingCalls: t.violatingCalls, recall: rate(t.tp, t.pos), compliantCalls: t.compliantCalls, falseAlarms: rate(t.fail, t.compliantCalls) }]),
    ),
  };
}

// ---------------------------------------------------------------- console table

const n = (x: number) => x.toLocaleString("en-US");
const three = (x: number) => (Number.isNaN(x) ? "  -  " : x.toFixed(3));
const withCi = (r: Rate) => (r.n === 0 ? "-".padEnd(19) : `${three(r.value)} (${three(r.ci.lo)}–${three(r.ci.hi)})`);
const verdictLine = (c: VerdictCounts) => `PASS ${n(c.PASS)}, FAIL ${n(c.FAIL)}, REVIEW ${n(c.NEEDS_REVIEW)}`;

/**
 * The count columns of the table. Each cell is right-aligned to its width and has a space before it, so even a
 * count wider than its column ("12,345,678") stays apart from its neighbour instead of running into it.
 */
const COUNT_COLUMNS = [
  ["pos", 6],
  ["TP", 6],
  ["FP", 6],
  ["FN", 6],
] as const;
const countCells = (values: readonly (number | null)[]) =>
  values.map((x, i) => " " + (x === null ? "" : n(x)).padStart(COUNT_COLUMNS[i]![1])).join("");

export function formatEvaluation(e: SetEval): string {
  const head = [
    `  ${e.name}: ${n(e.calls)} labelled calls${e.noVerdict ? ` (+${n(e.noVerdict)} with no verdict)` : ""}`,
    `    violating → ${verdictLine(e.verdicts.violating)}; compliant → ${verdictLine(e.verdicts.compliant)}`,
    `    missed violations (PASS) ${withCi(e.callLevel.missedViolations)}, false alarms (FAIL) ${withCi(e.callLevel.falseAlarms)}, sent to review ${withCi(e.callLevel.reviewRate)}`,
    `    ${"policy".padEnd(6)}${COUNT_COLUMNS.map(([h, w]) => " " + h.padStart(w)).join("")}  precision            recall               F1     +review  evid.  near-miss FAIL/review`,
  ];
  const rows = e.policies.map((p) =>
    [
      `    ${p.policyId.padEnd(6)}`,
      countCells([p.positives, p.tp, p.fp, p.fn]),
      `  ${withCi(p.precision)}`,
      `  ${withCi(p.recall)}`,
      `  ${three(p.f1)}`,
      `  ${three(p.flaggedRecall.value)}`,
      `  ${three(p.evidenceTurn.value)}`,
      `  ${p.nearMiss.calls ? `${p.nearMiss.fail}/${p.nearMiss.review} of ${p.nearMiss.calls}` : "-"}`,
    ].join(""),
  );
  const positives = e.policies.reduce((s, p) => s + p.positives, 0);
  const micro = `    ${"all".padEnd(6)}${countCells([positives, null, null, null])}  ${withCi(e.micro.precision)}  ${withCi(e.micro.recall)}  ${three(e.micro.f1)}`;
  return [...head, ...rows, micro].join("\n");
}
