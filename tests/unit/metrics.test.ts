import { describe, expect, it } from "vitest";
import { percentile, summarize } from "../../src/metrics/latency.ts";
import { buildReport, conservationLine, formatSummary } from "../../src/metrics/report.ts";
import { runPipeline } from "../../src/pipeline/auditor.ts";
import { sampleSources } from "../support/data.ts";

describe("latency", () => {
  it("uses nearest-rank percentiles, so every value reported was observed", () => {
    const sorted = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
    expect(percentile(sorted, 50)).toBe(5);
    expect(percentile(sorted, 95)).toBe(10);
    expect(percentile(sorted, 10)).toBe(1);
    expect(percentile([7], 99)).toBe(7);
    expect(percentile([], 50)).toBeNaN();
    expect(() => percentile(sorted, 0)).toThrow(RangeError);
  });

  it("summarizes unsorted values", () => {
    expect(summarize([30, 10, 20])).toEqual({ n: 3, mean: 20, p50: 20, p95: 30, p99: 30, max: 30 });
    expect(summarize([]).n).toBe(0);
  });
});

describe("run report", () => {
  it("adds up, and prints the conservation line", async () => {
    const result = await runPipeline(sampleSources(100, 5));
    const report = buildReport(result, { sources: ["sample"], concurrency: 4 });
    const v = report.verdicts;
    expect(v.PASS + v.FAIL + v.NEEDS_REVIEW).toBe(v.total);
    expect(Object.values(report.dlq.byReason).reduce((a, b) => a + b, 0)).toBe(report.dlq.total);
    expect(report.performance.perTurnMicros.n).toBe(result.turns);
    expect(formatSummary(report)).toContain("I1 conservation: OK");
  });

  it("explains a broken ledger", () => {
    const line = conservationLine({
      ok: false,
      ingested: 3,
      verdicts: 1,
      dlq: 0,
      duplicates: 0,
      missing: [1, 2],
      missingCount: 2,
      doubleCounted: [],
      unknown: [],
      outputMismatch: [],
    });
    expect(line).toMatch(/^I1 conservation: BROKEN .*2 records with no outcome \(e\.g\. 1, 2\)/);
  });
});
