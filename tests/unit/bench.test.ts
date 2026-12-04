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
  it("runs the stress run, the sweep and an LLM sample, and adds up", async () => {
    const out = mkdtempSync(join(tmpdir(), "vaa-bench-"));
    try {
      const { judge, asked } = fakeJudge();
      const r = await runBench({ calls: 300, seed: 5, sweepCalls: 200, concurrencies: [1, 3], outDir: out, llmSample: 6, judge });
      expect(r.stress!.run.conservation.ok).toBe(true);
      expect(r.stress!.run.verdicts.PASS + r.stress!.run.verdicts.FAIL + r.stress!.run.verdicts.NEEDS_REVIEW).toBe(300);
      expect(r.stress!.evaluation.map((e) => [e.name, e.calls])).toEqual([
        ["family A (development)", 100],
        ["family B (development since R1)", 100],
        ["family C (held-out)", 100],
      ]);
      expect(r.sweep!.points.map((p) => p.concurrency)).toEqual([1, 3]);
      expect(r.sweep!.deterministic).toBe(true);

      const l = r.llmSample!;
      expect(l.turns).toBeGreaterThanOrEqual(6);
      expect(asked).toHaveLength(l.turns);
      expect(l.decided).toBe(l.tp + l.fp + l.fn + l.tn);
      expect(l.decided).toBe(l.turns);
      expect(l.agreement.n).toBe(l.decided);
      // Every sampled call had a turn waiting for a decision, so without the judge none of them could PASS.
      expect(l.verdictsWithout.PASS).toBe(0);
      expect(formatBench(r)).toContain("I3: verdicts byte-identical at every worker count: yes");
    } finally {
      rmSync(out, { recursive: true, force: true });
    }
  });

  it("skips the parts set to 0, and the LLM sample without a judge", async () => {
    const out = mkdtempSync(join(tmpdir(), "vaa-bench-"));
    try {
      const lines: string[] = [];
      const r = await runBench({ calls: 0, seed: 5, sweepCalls: 0, concurrencies: [1], outDir: out, llmSample: 5, llm: null }, (l) => lines.push(l));
      expect([r.stress, r.sweep, r.llmSample]).toEqual([null, null, null]);
      expect(lines.join("\n")).toContain("LLM sample skipped: no GROQ_API_KEY");
      expect(formatBench(r)).toMatch(/^Environment: /);
    } finally {
      rmSync(out, { recursive: true, force: true });
    }
  });
});
