import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { formatBench, runBench } from "../../src/metrics/bench.ts";
import type { Judge, JudgeRequest } from "../../src/tiers/tier2Groq.ts";

/** A stand-in judge: calls every ambiguous P8 turn a violation and every P7 turn clean, quoting the turn itself. */
function fakeJudge(): { judge: Judge; asked: JudgeRequest[] } {
  const asked: JudgeRequest[] = [];
  return {
    asked,
    judge: {
      judge: async (req) => {
        asked.push(req);
        const turn = req.window.find((t) => t.i === req.turnIndex);
        const text = turn && turn.speaker !== "system" ? turn.text : "";
        return { ok: true, violation: req.policy.id === "P8", turnIndex: req.turnIndex, quote: text.slice(0, 20), rationale: "test", ms: 5, attempts: 1 };
      },
    },
  };
}

describe("bench", () => {
  it("runs the stress run, trials on 1 and 2 threads, the sweep, a load test and an LLM sample, and adds up", async () => {
    const out = mkdtempSync(join(tmpdir(), "vaa-bench-"));
    try {
      const { judge, asked } = fakeJudge();
      const r = await runBench({
        calls: 300,
        seed: 5,
        trials: 3,
        trialCalls: 90,
        threads: [1, 2],
        sweepCalls: 200,
        concurrencies: [1, 3],
        load: { multiples: [100], seconds: 0.3, burstMultiple: 1000, burstShape: { baseMultiple: 100, beforeSeconds: 0.1, peakSeconds: 0.1, afterSeconds: 0.1 } },
        outDir: out,
        llmSample: 6,
        judge,
      });
      expect(r.stress!.run.conservation.ok).toBe(true);
      expect(r.stress!.run.verdicts.PASS + r.stress!.run.verdicts.FAIL + r.stress!.run.verdicts.NEEDS_REVIEW).toBe(300);
      expect(r.stress!.evaluation.map((e) => [e.name, e.calls])).toEqual([
        ["family A (development)", 100],
        ["family B (development since R1)", 100],
        ["family C (development since R8)", 100],
      ]);
      expect(r.sweep!.points.map((p) => p.concurrency)).toEqual([1, 3]);
      expect(r.sweep!.deterministic).toBe(true);

      const t = r.trials!;
      expect([t.calls, t.trials, t.runs.length]).toEqual([90, 3, 3]);
      expect(t.conservationOk).toBe(true);
      expect(t.deterministic).toBe(true);
      expect(t.callsPerSec.values).toEqual(t.runs.map((x) => x.callsPerSec));
      expect(t.perTurnMicros.p99.values).toEqual(t.runs.map((x) => x.perTurnMicros.p99));
      expect(t.perCallMs.p50.n).toBe(3);
      expect(t.callsPerSec.meanCi95.lo).toBeLessThanOrEqual(t.callsPerSec.mean);
      expect(t.callsPerSec.medianCi95.hi).toBeLessThanOrEqual(t.callsPerSec.max);

      const sc = r.scaling!;
      expect(sc.points.map((p) => [p.threads, p.concurrency, p.runs.length])).toEqual([[2, 4, 3]]);
      expect(sc.deterministic).toBe(true);
      expect(sc.points[0]!.sameVerdicts).toBe(true);
      expect(sc.points[0]!.conservationOk).toBe(true);
      expect(sc.points[0]!.speedup).toBeCloseTo(sc.points[0]!.callsPerSec.median / t.callsPerSec.median, 10);
      expect(sc.points[0]!.efficiency).toBeCloseTo(sc.points[0]!.speedup / 2, 10);

      expect(r.load!.steps.map((s) => s.name)).toEqual(["100× production", "burst to 1,000×"]);
      expect(r.load!.ok).toBe(true);
      // The burst is replayed on the most threads, with the same arrivals.
      expect(r.loadThreads!.steps.map((s) => s.name)).toEqual(["burst to 1,000× on 2 threads"]);
      expect(r.loadThreads!.steps[0]!.arrivals).toBe(r.load!.steps[1]!.arrivals);
      expect(r.loadThreads!.ok).toBe(true);

      const l = r.llmSample!;
      expect(l.turns).toBeGreaterThanOrEqual(6);
      expect(asked).toHaveLength(l.turns);
      expect(l.decided).toBe(l.tp + l.fp + l.fn + l.tn);
      expect(l.decided).toBe(l.turns);
      expect(l.agreement.n).toBe(l.decided);
      // Every sampled call had a turn waiting for a decision, so without the judge none of them could PASS.
      expect(l.verdictsWithout.PASS).toBe(0);
      const text = formatBench(r);
      expect(text).toContain("I3: verdicts byte-identical at every worker count: yes");
      expect(text).toContain("I1 in every trial: OK; verdicts byte-identical across trials: yes");
      expect(text).toMatch(/calls\/s +[\d,]+ \[[\d,]+–[\d,]+\] +mean [\d,]+ ± [\d,]+ +CV [\d.]+%/);
      expect(text).toContain("verdicts under load identical to a batch run of the same calls: yes");
      expect(text).toContain("I3: verdicts byte-identical at every thread count: yes");
      expect(text).toMatch(/2 threads: [\d,]+ calls\/s \[[\d,]+–[\d,]+\], speed-up [\d.]+× \[[\d.]+–[\d.]+\]/);
    } finally {
      rmSync(out, { recursive: true, force: true });
    }
  }, 60_000);

  it("skips the parts set to 0, and the LLM sample without a judge", async () => {
    const out = mkdtempSync(join(tmpdir(), "vaa-bench-"));
    try {
      const lines: string[] = [];
      const r = await runBench({ calls: 0, seed: 5, sweepCalls: 0, concurrencies: [1], outDir: out, llmSample: 5, llm: null }, (l) => lines.push(l));
      expect([r.stress, r.trials, r.scaling, r.sweep, r.load, r.loadThreads, r.llmSample]).toEqual([null, null, null, null, null, null, null]);
      expect(lines.join("\n")).toContain("LLM sample skipped: no GROQ_API_KEY");
      expect(formatBench(r)).toMatch(/^Environment: /);
    } finally {
      rmSync(out, { recursive: true, force: true });
    }
  });
});
