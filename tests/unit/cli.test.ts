import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { USAGE, intFlag, main, parseArgs } from "../../src/cli.ts";

describe("parseArgs", () => {
  it("defaults to the run command", () => {
    expect(parseArgs([])).toEqual({ command: "run", flags: {} });
  });

  it("reads flags with values and bare switches", () => {
    expect(parseArgs(["generate", "--n", "2000", "--seed", "42", "--verbose"])).toEqual({
      command: "generate",
      flags: { n: "2000", seed: "42", verbose: true },
    });
  });

  it("treats leading flags as flags of the default run command", () => {
    expect(parseArgs(["--input", "calls.jsonl"])).toEqual({ command: "run", flags: { input: "calls.jsonl" } });
  });

  it("rejects unknown commands and stray arguments", () => {
    expect(() => parseArgs(["deploy"])).toThrow(/Unknown command/);
    expect(() => parseArgs(["run", "oops"])).toThrow(/Unexpected argument/);
  });
});

describe("run command", () => {
  it("audits generated calls plus the fixtures and writes every output file", async () => {
    const out = mkdtempSync(join(tmpdir(), "vaa-run-"));
    try {
      expect(await main(["run", "--generate", "30", "--held-out", "20", "--fresh", "25", "--unseen", "15", "--seed", "3", "--concurrency", "2", "--out", out])).toBe(0);
      const verdicts = readFileSync(join(out, "verdicts.jsonl"), "utf8").trim().split("\n");
      const report = JSON.parse(readFileSync(join(out, "report.json"), "utf8")) as {
        conservation: { ok: boolean; ingested: number };
        verdicts: { total: number };
        evaluation: { name: string; calls: number }[];
      };
      expect(report.conservation.ok).toBe(true);
      expect(report.verdicts.total).toBe(verdicts.length);
      // 30 family A + 20 family B + 25 family C + 15 family D + 67 adversarial + the valid calls in malformed.jsonl
      expect(verdicts.length).toBeGreaterThan(157);
      // Each labelled set is scored on its own: the development sets, the held-out set, the fixtures.
      expect(report.evaluation.map((e) => [e.name, e.calls])).toEqual([
        ["family A (development)", 30],
        ["family B (development since R1)", 20],
        ["family C (development since R8)", 25],
        ["family D (held-out)", 15],
        ["adversarial fixtures", 67],
      ]);
      expect(readFileSync(join(out, "dlq.jsonl"), "utf8")).toContain('"reason":"schema"');
      expect(readFileSync(join(out, "interventions.jsonl"), "utf8")).toContain('"policyId"');
    } finally {
      rmSync(out, { recursive: true, force: true });
    }
  });

  it("reads --input files and can leave the fixtures out", async () => {
    const dir = mkdtempSync(join(tmpdir(), "vaa-run-"));
    try {
      expect(await main(["generate", "--n", "20", "--seed", "4", "--out", dir])).toBe(0);
      expect(await main(["run", "--input", join(dir, "calls.jsonl"), "--out", join(dir, "a")])).toBe(0);
      expect(await main(["run", "--generate", "20", "--held-out", "0", "--fresh", "0", "--unseen", "0", "--seed", "4", "--no-fixtures", "--out", join(dir, "b")])).toBe(0);
      const a = readFileSync(join(dir, "a", "verdicts.jsonl"), "utf8");
      expect(a.trim().split("\n")).toHaveLength(20);
      expect(readFileSync(join(dir, "b", "verdicts.jsonl"), "utf8")).toBe(a);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rejects a missing input file and a bad concurrency", async () => {
    await expect(main(["run", "--input", "no/such/file.jsonl"])).rejects.toThrow(/not found/);
    await expect(main(["run", "--concurrency", "0"])).rejects.toThrow(/--concurrency must be an integer/);
  });

  it("rejects typos and flags that contradict each other, instead of ignoring them", async () => {
    await expect(main(["run", "--concurency", "8"])).rejects.toThrow(/Unknown flag --concurency for "run"\. Valid flags: --input, /);
    await expect(main(["generate", "--generate", "5"])).rejects.toThrow(/Unknown flag --generate for "generate"/);
    await expect(main(["run", "--input", "calls.jsonl", "--generate", "5"])).rejects.toThrow(/--input cannot be combined with --generate/);
    await expect(main(["run", "--no-fixtures", "yes"])).rejects.toThrow(/--no-fixtures takes no value/);
    await expect(main(["run", "--input", "calls.jsonl", "--held-out", "5"])).rejects.toThrow(/--input cannot be combined with --held-out/);
    await expect(main(["run", "--input", "calls.jsonl", "--fresh", "5"])).rejects.toThrow(/--input cannot be combined with --fresh/);
    await expect(main(["run", "--input", "calls.jsonl", "--unseen", "5"])).rejects.toThrow(/--input cannot be combined with --unseen/);
    await expect(main(["run", "--labels", "labels.jsonl"])).rejects.toThrow(/--labels goes with --input/);
  });
});

describe("help", () => {
  it.each([["--help"], ["-h"], ["help"], ["run", "--help"]])("prints usage for %s", async (...argv) => {
    const lines: string[] = [];
    const spy = vi.spyOn(console, "log").mockImplementation((s: string) => void lines.push(s));
    try {
      expect(await main(argv)).toBe(0);
    } finally {
      spy.mockRestore();
    }
    expect(lines.join("\n")).toBe(USAGE);
    for (const flag of ["--input", "--labels", "--generate", "--held-out", "--fresh", "--seed", "--no-fixtures", "--concurrency", "--out", "--no-llm", "--n", "--family"]) expect(USAGE).toContain(flag);
  });
});

describe("generate command", () => {
  it("writes calls.jsonl and labels.jsonl with one line per call", async () => {
    const out = mkdtempSync(join(tmpdir(), "vaa-cli-"));
    try {
      expect(await main(["generate", "--n", "25", "--seed", "7", "--out", out])).toBe(0);
      for (const file of ["calls.jsonl", "labels.jsonl"]) {
        expect(readFileSync(join(out, file), "utf8").trim().split("\n")).toHaveLength(25);
      }
      expect(await main(["generate", "--n", "5", "--seed", "7", "--family", "C", "--out", out])).toBe(0);
      const labels = readFileSync(join(out, "labels.jsonl"), "utf8").trim().split("\n");
      expect(labels).toHaveLength(5);
      expect(labels.every((l) => (JSON.parse(l) as { family: string }).family === "C")).toBe(true);
    } finally {
      rmSync(out, { recursive: true, force: true });
    }
  });

  it("rejects bad flags with a clear message", async () => {
    await expect(main(["generate", "--n", "0"])).rejects.toThrow(/--n must be an integer from 1/);
    await expect(main(["generate", "--seed", "abc"])).rejects.toThrow(/--seed must be an integer/);
    await expect(main(["generate", "--family", "Z"])).rejects.toThrow(/Unknown family "Z"/);
    await expect(main(["generate", "--out"])).rejects.toThrow(/--out needs a value/);
  });
});

describe("bench command", () => {
  it("writes trials and the load test to bench.json", async () => {
    const out = mkdtempSync(join(tmpdir(), "vaa-cli-"));
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      const args = ["bench", "--calls", "0", "--trials", "2", "--trial-calls", "60", "--threads", "1", "--sweep", "0", "--load", "50,100", "--load-seconds", "1", "--burst", "0", "--out", out];
      expect(await main(args)).toBe(0);
      const report = JSON.parse(readFileSync(join(out, "bench.json"), "utf8")) as {
        stress: unknown;
        scaling: unknown;
        trials: { trials: number; calls: number; callsPerSec: { n: number } };
        load: { ok: boolean; steps: { name: string; segments: { seconds: number }[] }[] };
      };
      expect(report.stress).toBeNull();
      expect(report.scaling).toBeNull();
      expect([report.trials.trials, report.trials.calls, report.trials.callsPerSec.n]).toEqual([2, 60, 2]);
      expect(report.load.ok).toBe(true);
      expect(report.load.steps.map((s) => s.name)).toEqual(["50× production", "100× production"]);
      expect(report.load.steps.every((s) => s.segments[0]!.seconds === 1)).toBe(true);
    } finally {
      log.mockRestore();
      rmSync(out, { recursive: true, force: true });
    }
  }, 60_000);

  it("rejects bad trial and load flags before running anything", async () => {
    await expect(main(["bench", "--trials", "-1"])).rejects.toThrow(/--trials must be an integer from 0 to 100/);
    await expect(main(["bench", "--trial-calls", "0"])).rejects.toThrow(/--trial-calls must be an integer from 1/);
    await expect(main(["bench", "--load", "10,abc"])).rejects.toThrow(/--load must be a comma-separated list of integers from 1 to 100000/);
    await expect(main(["bench", "--load-seconds", "1.5"])).rejects.toThrow(/--load-seconds must be an integer/);
    await expect(main(["bench", "--burst", "-5"])).rejects.toThrow(/--burst must be an integer from 0/);
    await expect(main(["bench", "--concurrency", "0,2"])).rejects.toThrow(/--concurrency must be a comma-separated list of integers from 1 to 256/);
    await expect(main(["bench", "--threads", "1,x"])).rejects.toThrow(/--threads must be a comma-separated list of integers from 1 to 256/);
  });
});

describe("run --threads", () => {
  it("rejects a bad thread count, and threads together with tier 2", async () => {
    await expect(main(["run", "--threads", "0"])).rejects.toThrow(/--threads must be an integer from 1 to 256/);
    vi.stubEnv("GROQ_API_KEY", "test-key");
    try {
      await expect(main(["run", "--threads", "2", "--generate", "5"])).rejects.toThrow(/--threads above 1 audits without tier 2/);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe("intFlag", () => {
  it("uses the default when the flag is absent and checks the range otherwise", () => {
    expect(intFlag({}, "n", 5, 1, 10)).toBe(5);
    expect(intFlag({ n: "7" }, "n", 5, 1, 10)).toBe(7);
    expect(() => intFlag({ n: "11" }, "n", 5, 1, 10)).toThrow();
    expect(() => intFlag({ n: "2.5" }, "n", 5, 1, 10)).toThrow();
    expect(() => intFlag({ n: true }, "n", 5, 1, 10)).toThrow();
  });
});
