import { describe, expect, it } from "vitest";
import { main, parseArgs } from "../../src/cli.ts";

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
