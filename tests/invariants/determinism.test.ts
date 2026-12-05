import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { main } from "../../src/cli.ts";
import { compileCatalog } from "../../src/monitors/compile.ts";
import { auditCall, runPipeline, type PipelineResult } from "../../src/pipeline/auditor.ts";
import { AuditThreadPool } from "../../src/pipeline/threadPool.ts";
import { auditTier0 } from "../../src/tiers/tier0.ts";
import { adversarialCalls, foreignLines, generated, sampleSources } from "../support/data.ts";

/**
 * I3 Determinism: the audit output (verdicts, DLQ, duplicates, interventions) is byte-identical across runs,
 * across concurrency and across audit threads, however the workers' completion order falls. Timings are the only part of a run
 * that may differ, and they are kept out of these outputs.
 */

function outputBytes(r: PipelineResult): string {
  return JSON.stringify([r.verdicts, r.dlq, r.duplicates, r.interventions, r.conservation]);
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

describe("I3 determinism", () => {
  it("gives byte-identical output at concurrency 1 and 8, and on a second run", async () => {
    const one = outputBytes(await runPipeline(sampleSources(2000, 42), { concurrency: 1 }));
    const eight = outputBytes(await runPipeline(sampleSources(2000, 42), { concurrency: 8 }));
    const again = outputBytes(await runPipeline(sampleSources(2000, 42), { concurrency: 8 }));
    expect(eight).toBe(one);
    expect(again).toBe(one);
  }, 60_000);

  it("keeps output in input order when workers finish out of order", async () => {
    const finished: number[] = [];
    let k = 0;
    const jittery = async (call: Parameters<typeof auditCall>[0]) => {
      const mine = k++;
      await sleep((mine * 7919) % 5); // uneven delays, so later calls often finish first
      finished.push(mine);
      return auditCall(call);
    };
    const sequential = await runPipeline(sampleSources(150, 9), { concurrency: 1 });
    const shuffled = await runPipeline(sampleSources(150, 9), { concurrency: 8, audit: jittery });
    expect(finished).not.toEqual([...finished].sort((a, b) => a - b));
    expect(outputBytes(shuffled)).toBe(outputBytes(sequential));
  });

  it("does not depend on state left over from earlier calls or a fresh compile of the catalog", () => {
    const calls = [...adversarialCalls(), ...generated(200, 13)];
    const forward = calls.map((c) => JSON.stringify(auditTier0(c)));
    const fresh = compileCatalog();
    const backward = [...calls].reverse().map((c) => JSON.stringify(auditTier0(c, fresh)));
    expect(backward.reverse()).toEqual(forward);
  });

  it("gives byte-identical output in-process and on 4 audit threads, for documented and adapted calls alike", async () => {
    const sources = () => [...sampleSources(600, 42), { name: "foreign", lines: foreignLines() }];
    const pool = new AuditThreadPool({ threads: 4 });
    try {
      const inProcess = outputBytes(await runPipeline(sources(), { concurrency: 1 }));
      const threaded = outputBytes(await runPipeline(sources(), { concurrency: 8, audit: (call, input) => pool.audit(call, input) }));
      expect(threaded).toBe(inProcess);
    } finally {
      await pool.close();
    }
  }, 60_000);

  it("writes byte-identical files from CLI runs in-process and on 3 threads", async () => {
    const dir = mkdtempSync(join(tmpdir(), "vaa-det-"));
    try {
      expect(await main(["run", "--generate", "200", "--held-out", "200", "--fresh", "200", "--unseen", "200", "--out", join(dir, "a")])).toBe(0);
      expect(await main(["run", "--generate", "200", "--held-out", "200", "--fresh", "200", "--unseen", "200", "--threads", "3", "--out", join(dir, "b")])).toBe(0);
      for (const file of ["verdicts.jsonl", "dlq.jsonl", "interventions.jsonl"]) {
        expect(readFileSync(join(dir, "b", file), "utf8"), file).toBe(readFileSync(join(dir, "a", file), "utf8"));
      }
      const report = JSON.parse(readFileSync(join(dir, "b", "report.json"), "utf8")) as { environment: { threads: number; concurrency: number } };
      expect(report.environment).toMatchObject({ threads: 3, concurrency: 6 });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  it("writes byte-identical files from two CLI runs at different concurrency", async () => {
    const dir = mkdtempSync(join(tmpdir(), "vaa-det-"));
    try {
      expect(await main(["run", "--generate", "300", "--held-out", "300", "--fresh", "300", "--unseen", "300", "--concurrency", "1", "--out", join(dir, "a")])).toBe(0);
      expect(await main(["run", "--generate", "300", "--held-out", "300", "--fresh", "300", "--unseen", "300", "--concurrency", "6", "--out", join(dir, "b")])).toBe(0);
      for (const file of ["verdicts.jsonl", "dlq.jsonl", "interventions.jsonl"]) {
        expect(readFileSync(join(dir, "b", file), "utf8"), file).toBe(readFileSync(join(dir, "a", file), "utf8"));
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
