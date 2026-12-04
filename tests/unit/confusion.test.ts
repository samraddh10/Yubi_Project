import fc from "fast-check";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { evaluateSet, formatEvaluation, readTruths, type Truth } from "../../src/metrics/confusion.ts";
import { f1, rate, wilson } from "../../src/metrics/wilson.ts";
import type { Finding, PolicyId, Verdict } from "../../src/types.ts";

describe("wilson", () => {
  it("matches hand-computed 95% intervals", () => {
    const half = wilson(5, 10);
    expect(half.lo).toBeCloseTo(0.2366, 4);
    expect(half.hi).toBeCloseTo(0.7634, 4);
    expect(wilson(0, 10)).toEqual({ lo: 0, hi: expect.closeTo(0.2775, 4) });
    expect(wilson(10, 10)).toEqual({ lo: expect.closeTo(0.7225, 4), hi: 1 });
    expect(wilson(0, 0).lo).toBeNaN();
    expect(() => wilson(3, 2)).toThrow(RangeError);
  });

  it("always contains the point estimate and stays inside [0, 1]", () => {
    fc.assert(
      fc.property(fc.integer({ min: 1, max: 100_000 }), fc.double({ min: 0, max: 1, noNaN: true }), (n, share) => {
        const k = Math.floor(share * n);
        const { lo, hi } = wilson(k, n);
        return lo >= 0 && hi <= 1 && lo <= k / n && k / n <= hi;
      }),
    );
  });

  it("f1 and rate handle the empty cases", () => {
    expect(f1(1, 0.5)).toBeCloseTo(2 / 3, 10);
    expect(f1(0, 0)).toBe(0);
    expect(f1(Number.NaN, 1)).toBeNaN();
    expect(rate(0, 0).value).toBeNaN();
  });
});

const finding = (policyId: PolicyId, turnIndex: number | null, severity: Finding["severity"] = "high"): Finding => ({
  policyId,
  severity,
  turnIndex,
  quote: "q",
  tier: 0,
  tags: [],
});
const verdict = (callId: string, findings: Finding[]): Verdict => ({
  callId,
  verdict: findings.some((f) => f.severity === "high") ? "FAIL" : findings.length ? "NEEDS_REVIEW" : "PASS",
  findings,
  reasons: [],
});
const truth = (callId: string, violations: Truth["violations"], nearMissOf: PolicyId[] = [], tags: string[] = []): Truth => ({ callId, violations, nearMissOf, tags });

describe("evaluateSet", () => {
  const truths = new Map(
    [
      truth("c1", [{ policyId: "P3", turnIndex: 2 }], [], ["hinglish"]), // caught on the right turn
      truth("c2", [{ policyId: "P3", turnIndex: 4 }]), // caught on the wrong turn
      truth("c3", [{ policyId: "P3", turnIndex: 2 }], [], ["hinglish"]), // only sent to review
      truth("c4", [{ policyId: "P6", turnIndex: null }]), // missed
      truth("c5", [], ["P3"], ["hinglish"]), // near miss that FAILed: a false positive
      truth("c6", [], ["P4"]), // near miss sent to review
      truth("c7", []), // clean, passed
      truth("c8", [{ policyId: "P1", turnIndex: 0 }]), // no verdict (DLQ)
    ].map((t) => [t.callId, t]),
  );
  const verdicts = [
    verdict("c1", [finding("P3", 2)]),
    verdict("c2", [finding("P3", 6)]),
    verdict("c3", [finding("P3", 2, "medium")]),
    verdict("c4", []),
    verdict("c5", [finding("P3", 2)]),
    verdict("c6", [finding("P4", 3, "low")]),
    verdict("c7", []),
    verdict("other", [finding("P1", 0)]), // not in this set: ignored
  ];
  const e = evaluateSet({ name: "toy", truths }, verdicts);
  const p = (id: PolicyId) => e.policies.find((x) => x.policyId === id)!;

  it("counts the confusion matrix per policy at the call level", () => {
    expect(e.calls).toBe(7);
    expect(e.noVerdict).toBe(1);
    expect(p("P3")).toMatchObject({ positives: 3, negatives: 4, tp: 2, fp: 1, fn: 1, tn: 3 });
    expect(p("P3").precision.value).toBeCloseTo(2 / 3, 10);
    expect(p("P3").recall.value).toBeCloseTo(2 / 3, 10);
    expect(p("P3").flaggedRecall.k).toBe(3);
    expect(p("P6")).toMatchObject({ positives: 1, tp: 0, fn: 1 });
  });

  it("checks the evidence turn and the near misses", () => {
    expect(p("P3").evidenceTurn).toMatchObject({ k: 1, n: 2 });
    expect(p("P3").nearMiss).toEqual({ calls: 1, fail: 1, review: 0 });
    expect(p("P4").nearMiss).toEqual({ calls: 1, fail: 0, review: 1 });
  });

  it("summarizes verdicts, call-level rates and tags", () => {
    expect(e.verdicts.violating).toEqual({ PASS: 1, FAIL: 2, NEEDS_REVIEW: 1 });
    expect(e.verdicts.compliant).toEqual({ PASS: 1, FAIL: 1, NEEDS_REVIEW: 1 });
    expect(e.callLevel.missedViolations).toMatchObject({ k: 1, n: 4 });
    expect(e.callLevel.falseAlarms).toMatchObject({ k: 1, n: 3 });
    expect(e.byTag.hinglish).toMatchObject({ violatingCalls: 2, compliantCalls: 1, recall: { k: 1, n: 2 }, falseAlarms: { k: 1, n: 1 } });
    expect(e.micro.recall).toMatchObject({ k: 2, n: 4 });
    expect(formatEvaluation(e)).toMatch(/ P3 +3 +2 +1 +1 /);
  });

  it("keeps the count columns apart and aligned, even at counts of 1,000 or more", () => {
    const big = { ...e, policies: e.policies.map((x) => (x.policyId === "P8" ? { ...x, positives: 221, tp: 145, fp: 1422, fn: 76 } : x)) };
    const lines = formatEvaluation(big).split("\n");
    const header = lines.find((l) => l.includes("policy"))!;
    const row = lines.find((l) => l.startsWith("    P8"))!;
    expect(row).toMatch(/ P8 +221 +145 +1,422 +76 /);
    // Each count ends where its header label ends.
    for (const [label, value] of [["pos", "221"], ["TP", "145"], ["FP", "1,422"], ["FN", "76"]] as const) {
      expect(row.indexOf(` ${value} `) + value.length + 1, label).toBe(header.indexOf(` ${label} `) + label.length + 1);
    }
  });
});

describe("readTruths", () => {
  it("reads generator and fixture labels, and rejects bad lines", () => {
    const dir = mkdtempSync(join(tmpdir(), "vaa-truth-"));
    try {
      const good = join(dir, "good.jsonl");
      writeFileSync(
        good,
        [
          JSON.stringify({ callId: "a", family: "B", kind: "single", violations: [{ policyId: "P2", turnIndex: 1 }], nearMissOf: [], tags: ["x"] }),
          "",
          JSON.stringify({ callId: "b", violations: [], nearMissOf: ["P4"], afterInjection: [], note: "fixture" }),
        ].join("\n"),
      );
      const truths = readTruths(good);
      expect(truths.get("a")).toEqual({ callId: "a", violations: [{ policyId: "P2", turnIndex: 1 }], nearMissOf: [], tags: ["x"] });
      expect(truths.get("b")?.nearMissOf).toEqual(["P4"]);

      const bad = join(dir, "bad.jsonl");
      writeFileSync(bad, '{"callId":"a","violations":[{"policyId":"P9","turnIndex":1}]}\n');
      expect(() => readTruths(bad)).toThrow(/bad\.jsonl:1: not a label/);
      writeFileSync(bad, '{"callId":"a","violations":[]}\n{"callId":"a","violations":[]}\n');
      expect(() => readTruths(bad)).toThrow(/labelled twice/);
      writeFileSync(bad, "{nope\n");
      expect(() => readTruths(bad)).toThrow(/not JSON/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
