import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { main } from "../../src/cli.ts";
import { writeDataset } from "../../src/generator/generate.ts";

/**
 * I7 Label isolation: the auditor never reads ground truth. Verdicts are byte-identical whether labels.jsonl
 * sits next to the input, is missing, or is replaced by garbage, and the code on the audit path does not
 * refer to labels at all.
 */

const verdictsOf = (dir: string) => readFileSync(join(dir, "verdicts.jsonl"), "utf8");

describe("I7 label isolation", () => {
  it("gives the same verdicts with labels present, absent, or corrupted", async () => {
    const root = mkdtempSync(join(tmpdir(), "vaa-labels-"));
    try {
      const withLabels = join(root, "with");
      writeDataset({ n: 400, seed: 31, family: "A" }, withLabels);
      const without = join(root, "without");
      const corrupted = join(root, "corrupted");
      for (const dir of [without, corrupted]) {
        mkdirSync(dir);
        copyFileSync(join(withLabels, "calls.jsonl"), join(dir, "calls.jsonl"));
      }
      // Wrong answers for every call: if anything read them, the verdicts would move.
      const wrong = readFileSync(join(withLabels, "labels.jsonl"), "utf8").replace(/"kind":"clean"/g, '"kind":"single"').replace(/"P\d"/g, '"P3"');
      writeFileSync(join(corrupted, "labels.jsonl"), wrong);

      for (const dir of [withLabels, without, corrupted]) {
        expect(await main(["run", "--input", join(dir, "calls.jsonl"), "--out", join(dir, "out")])).toBe(0);
      }
      const reference = verdictsOf(join(withLabels, "out"));
      expect(reference.trim().split("\n")).toHaveLength(400);
      expect(verdictsOf(join(without, "out"))).toBe(reference);
      expect(verdictsOf(join(corrupted, "out"))).toBe(reference);

      // Scoring with --labels, right or wrong, reads the labels after the audit: the verdicts do not move.
      for (const [name, labels] of [["scored", join(withLabels, "labels.jsonl")], ["misscored", join(corrupted, "labels.jsonl")]] as const) {
        expect(await main(["run", "--input", join(withLabels, "calls.jsonl"), "--labels", labels, "--out", join(root, name)])).toBe(0);
        expect(verdictsOf(join(root, name))).toBe(reference);
      }
      const scores = (name: string) => (JSON.parse(readFileSync(join(root, name, "report.json"), "utf8")) as { evaluation: unknown[] }).evaluation;
      expect(scores("scored")).toHaveLength(1);
      expect(scores("misscored")).not.toEqual(scores("scored"));

      // Generating in memory (where each call comes with its label) gives the same verdicts as the file.
      const generated = join(root, "generated");
      expect(await main(["run", "--generate", "400", "--held-out", "0", "--fresh", "0", "--unseen", "0", "--seed", "31", "--no-fixtures", "--out", generated])).toBe(0);
      expect(verdictsOf(generated)).toBe(reference);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("keeps labels out of the code on the audit path", () => {
    const auditPath = ["pipeline", "tiers", "monitors", "detectors", "normalize", "policies"];
    const src = new URL("../../src/", import.meta.url);
    let files = 0;
    for (const dir of auditPath) {
      for (const name of readdirSync(new URL(`${dir}/`, src))) {
        const text = readFileSync(new URL(`${dir}/${name}`, src), "utf8");
        files++;
        expect(text, `${dir}/${name}`).not.toMatch(/LabelSchema|\btype Label\b|\bLabel\b|labels\.jsonl|generator\//);
      }
    }
    expect(files).toBeGreaterThan(15);
  });
});
