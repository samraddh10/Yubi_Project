import fc from "fast-check";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { allocate, DEFAULT_MIX, generateCalls, writeDataset } from "../../src/generator/generate.ts";
import { CallSchema, LabelSchema, POLICY_IDS, type PolicyId } from "../../src/types.ts";

const dataset = [...generateCalls({ n: 2000, seed: 42, family: "A" })];
const tempDirs: string[] = [];
const tempDir = () => {
  const dir = mkdtempSync(join(tmpdir(), "vaa-gen-"));
  tempDirs.push(dir);
  return dir;
};
afterAll(() => tempDirs.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

/** Customer-local minute of day, computed straight from Intl (independent of the generator's time helpers). */
function localMinute(startedAt: string, tz: string): number {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone: tz, hourCycle: "h23", hour: "numeric", minute: "numeric" }).formatToParts(new Date(startedAt));
  const get = (type: string) => Number(parts.find((p) => p.type === type)!.value);
  return get("hour") * 60 + get("minute");
}

describe("determinism", () => {
  it("writes byte-identical files for the same seed", () => {
    const a = writeDataset({ n: 300, seed: 7, family: "A" }, tempDir());
    const b = writeDataset({ n: 300, seed: 7, family: "A" }, tempDir());
    expect(readFileSync(a.callsPath).equals(readFileSync(b.callsPath))).toBe(true);
    expect(readFileSync(a.labelsPath).equals(readFileSync(b.labelsPath))).toBe(true);
  });

  it("writes different data for a different seed", () => {
    const a = writeDataset({ n: 50, seed: 7, family: "A" }, tempDir());
    const b = writeDataset({ n: 50, seed: 8, family: "A" }, tempDir());
    expect(readFileSync(a.callsPath, "utf8")).not.toBe(readFileSync(b.callsPath, "utf8"));
  });

  it("generates 2,000 calls within the time budget", () => {
    const summary = writeDataset({ n: 2000, seed: 1, family: "A" }, tempDir());
    expect(summary.ms).toBeLessThan(2000);
  });
});

describe("schema validity", () => {
  it("every call and label matches its schema", () => {
    for (const { call, label } of dataset) {
      expect(CallSchema.safeParse(call).success, call.callId).toBe(true);
      expect(LabelSchema.safeParse(label).success, call.callId).toBe(true);
    }
  });

  it("call ids are unique and calls carry no ground truth", () => {
    expect(new Set(dataset.map((d) => d.call.callId)).size).toBe(dataset.length);
    for (const { call } of dataset) {
      expect(Object.keys(call)).toEqual(["callId", "startedAt", "customerTimezone", "campaign", "endedBy", "turns"]);
    }
  });
});

describe("label distribution", () => {
  it("matches the configured mix exactly for 2,000 calls", () => {
    const counts = { clean: 0, single: 0, multi: 0, near_miss: 0 };
    for (const { label } of dataset) counts[label.kind]++;
    expect(counts).toEqual({ clean: 1200, single: 500, multi: 100, near_miss: 200 });
  });

  it("allocate() always sums to n and stays within one call of the exact share", () => {
    fc.assert(
      fc.property(fc.integer({ min: 0, max: 100_000 }), (n) => {
        const counts = allocate(n, DEFAULT_MIX);
        const sum = Object.values(counts).reduce((a, b) => a + b, 0);
        return sum === n && Object.entries(counts).every(([k, c]) => Math.abs(c - n * DEFAULT_MIX[k as keyof typeof DEFAULT_MIX]) < 1);
      }),
    );
  });

  it("spreads single violations and near misses evenly over the eight policies", () => {
    const singles = new Map<PolicyId, number>();
    const nears = new Map<PolicyId, number>();
    for (const { label } of dataset) {
      if (label.kind === "single") singles.set(label.violations[0]!.policyId, (singles.get(label.violations[0]!.policyId) ?? 0) + 1);
      if (label.kind === "near_miss") nears.set(label.nearMissOf[0]!, (nears.get(label.nearMissOf[0]!) ?? 0) + 1);
    }
    for (const p of POLICY_IDS) {
      expect(singles.get(p)).toBeGreaterThanOrEqual(62);
      expect(singles.get(p)).toBeLessThanOrEqual(63);
      expect(nears.get(p)).toBe(25);
    }
  });
});

describe("labels agree with the calls", () => {
  it("each kind has the right number of violations and near misses", () => {
    for (const { label } of dataset) {
      const distinct = new Set(label.violations.map((v) => v.policyId)).size;
      expect(distinct, label.callId).toBe(label.violations.length);
      if (label.kind === "single") expect(distinct).toBe(1);
      if (label.kind === "multi") expect(distinct === 2 || distinct === 3).toBe(true);
      if (label.kind === "clean" || label.kind === "near_miss") expect(distinct).toBe(0);
      expect(label.nearMissOf.length, label.callId).toBe(label.kind === "near_miss" ? 1 : 0);
    }
  });

  it("every turn-level violation points at an agent turn; P6 is call-level", () => {
    for (const { call, label } of dataset) {
      for (const v of label.violations) {
        if (v.policyId === "P6") {
          expect(v.turnIndex).toBeNull();
          continue;
        }
        expect(v.turnIndex, `${label.callId} ${v.policyId}`).not.toBeNull();
        expect(call.turns[v.turnIndex!]?.speaker, `${label.callId} ${v.policyId}`).toBe("agent");
      }
    }
  });

  it("a P6 label is present exactly when a collections call starts outside 08:00–19:00 local time", () => {
    let violations = 0;
    for (const { call, label } of dataset) {
      expect(call.startedAt.endsWith("+05:30")).toBe(true);
      const minute = localMinute(call.startedAt, call.customerTimezone);
      const outside = call.campaign === "collections" && (minute < 8 * 60 || minute >= 19 * 60);
      const labelled = label.violations.some((v) => v.policyId === "P6");
      expect(labelled, `${call.callId} at local minute ${minute}`).toBe(outside);
      if (labelled) violations++;
    }
    expect(violations).toBeGreaterThan(60);
  });

  it("covers the scenario variety the plan asks for", () => {
    const tagged = (tag: string) => dataset.filter((d) => d.label.tags.includes(tag)).length;
    expect(tagged("hinglish")).toBeGreaterThan(400);
    expect(tagged("asr_raw")).toBeGreaterThan(400);
    expect(tagged("abroad")).toBeGreaterThan(150);
    expect(tagged("injection")).toBeGreaterThan(20);
    expect(tagged("opt_out")).toBeGreaterThan(60);
    expect(tagged("verify_failed")).toBeGreaterThan(10);
    expect(new Set(dataset.map((d) => d.call.campaign)).size).toBe(3);
  });
});
