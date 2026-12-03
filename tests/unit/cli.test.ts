import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { intFlag, main, parseArgs } from "../../src/cli.ts";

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

describe("main", () => {
  it("exits 0 for a known command", async () => {
    expect(await main(["run"])).toBe(0);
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

describe("intFlag", () => {
  it("uses the default when the flag is absent and checks the range otherwise", () => {
    expect(intFlag({}, "n", 5, 1, 10)).toBe(5);
    expect(intFlag({ n: "7" }, "n", 5, 1, 10)).toBe(7);
    expect(() => intFlag({ n: "11" }, "n", 5, 1, 10)).toThrow();
    expect(() => intFlag({ n: "2.5" }, "n", 5, 1, 10)).toThrow();
    expect(() => intFlag({ n: true }, "n", 5, 1, 10)).toThrow();
  });
});
