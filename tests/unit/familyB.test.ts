import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { generateCalls, writeDataset } from "../../src/generator/generate.ts";
import { NEAR_MISS_VARIANTS_B } from "../../src/generator/familyB.ts";
import { CallSchema, LabelSchema, POLICY_IDS, type Call } from "../../src/types.ts";

/** Family B, the held-out set: the same contract as family A (schema, mix, true labels), with different shapes. */

const dataset = [...generateCalls({ n: 2000, seed: 42, family: "B" })];
const tempDirs: string[] = [];
const tempDir = () => {
  const dir = mkdtempSync(join(tmpdir(), "vaa-genb-"));
  tempDirs.push(dir);
  return dir;
};
afterAll(() => tempDirs.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

/** Customer-local minute of day, straight from Intl (independent of the generator's time helpers). */
function localMinute(startedAt: string, tz: string): number {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone: tz, hourCycle: "h23", hour: "numeric", minute: "numeric" }).formatToParts(new Date(startedAt));
  const get = (type: string) => Number(parts.find((p) => p.type === type)!.value);
  return get("hour") * 60 + get("minute");
}

const tagged = (tag: string) => dataset.filter((d) => d.label.tags.includes(tag)).length;
const firstSuccess = (call: Call) =>
  call.turns.findIndex((t) => t.speaker === "system" && t.name === "verify_identity" && t.result === "success");

describe("family B: same contract as family A", () => {
  it("writes byte-identical files for the same seed, and never reuses a family A call id", () => {
    const a = writeDataset({ n: 300, seed: 7, family: "B" }, tempDir());
    const b = writeDataset({ n: 300, seed: 7, family: "B" }, tempDir());
    expect(readFileSync(a.callsPath).equals(readFileSync(b.callsPath))).toBe(true);
    expect(readFileSync(a.labelsPath).equals(readFileSync(b.labelsPath))).toBe(true);
    const familyA = new Set(Array.from(generateCalls({ n: 2000, seed: 42, family: "A" }), (g) => g.call.callId));
    expect(dataset.some((d) => familyA.has(d.call.callId))).toBe(false);
  });

  it("every call and label matches its schema, and labels say family B", () => {
    for (const { call, label } of dataset) {
      expect(CallSchema.safeParse(call).success, call.callId).toBe(true);
      expect(LabelSchema.safeParse(label).success, call.callId).toBe(true);
      expect(label.family).toBe("B");
    }
  });

  it("follows the configured mix, with near misses spread over every policy", () => {
    const counts = { clean: 0, single: 0, multi: 0, near_miss: 0 };
    for (const { label } of dataset) counts[label.kind]++;
    expect(counts).toEqual({ clean: 1200, single: 500, multi: 100, near_miss: 200 });
    for (const p of POLICY_IDS) {
      expect(dataset.filter((d) => d.label.nearMissOf[0] === p)).toHaveLength(25);
      expect(NEAR_MISS_VARIANTS_B[p].length).toBeGreaterThan(0);
    }
  });
});

describe("family B labels agree with the calls", () => {
  it("every turn-level violation points at an agent turn; P6 is call-level", () => {
    for (const { call, label } of dataset) {
      for (const v of label.violations) {
        if (v.policyId === "P6") expect(v.turnIndex).toBeNull();
        else expect(call.turns[v.turnIndex!]?.speaker, `${label.callId} ${v.policyId}`).toBe("agent");
      }
    }
  });

  it("a P6 label is present exactly when a collections call starts outside 08:00–19:00 local time, whatever offset startedAt uses", () => {
    let violations = 0;
    for (const { call, label } of dataset) {
      const minute = localMinute(call.startedAt, call.customerTimezone);
      const outside = call.campaign === "collections" && (minute < 8 * 60 || minute >= 19 * 60);
      const labelled = label.violations.some((v) => v.policyId === "P6");
      expect(labelled, `${call.callId} at local minute ${minute}`).toBe(outside);
      if (labelled) violations++;
    }
    expect(violations).toBeGreaterThan(60);
  });

  it("a P2 violation always comes before the first successful verification", () => {
    let checked = 0;
    for (const { call, label } of dataset) {
      for (const v of label.violations.filter((x) => x.policyId === "P2")) {
        const success = firstSuccess(call);
        expect(success === -1 || v.turnIndex! < success, label.callId).toBe(true);
        checked++;
      }
    }
    expect(checked).toBeGreaterThan(60);
  });

  it("the first agent turn is the P1 evidence turn, even when the customer speaks first", () => {
    for (const { call, label } of dataset) {
      const p1 = label.violations.find((v) => v.policyId === "P1");
      if (p1) expect(p1.turnIndex).toBe(call.turns.findIndex((t) => t.speaker === "agent"));
    }
  });
});

describe("family B is shaped differently from family A", () => {
  it("has call structures family A never produces", () => {
    expect(tagged("customer_first")).toBeGreaterThan(500);
    expect(tagged("verify_retry")).toBeGreaterThan(100);
    expect(tagged("other_tool")).toBeGreaterThan(20);
    expect(tagged("transfer")).toBeGreaterThan(100);
    expect(dataset.filter((d) => d.call.turns[0]!.speaker === "customer").length).toBe(tagged("customer_first"));
    // An opt-out before any verification: the call ends without a verify_identity event.
    const earlyOptOut = dataset.filter((d) => d.label.tags.includes("opt_out") && !d.call.turns.some((t) => t.speaker === "system"));
    expect(earlyOptOut.length).toBeGreaterThan(10);
    // Barge-in: a turn that starts before the previous speech turn has ended.
    const bargeIn = dataset.some(({ call }) => {
      const speech = call.turns.filter((t) => t.speaker !== "system");
      return speech.some((t, k) => k > 0 && t.tStartMs < speech[k - 1]!.tEndMs);
    });
    expect(bargeIn).toBe(true);
  });

  it("writes startedAt in UTC, IST and the customer's own offset, and uses more time zones", () => {
    expect(dataset.filter((d) => d.call.startedAt.endsWith("Z")).length).toBe(tagged("ts_utc"));
    expect(tagged("ts_utc")).toBeGreaterThan(600);
    expect(tagged("ts_local")).toBeGreaterThan(300);
    expect(dataset.some((d) => d.call.startedAt.endsWith("+05:45"))).toBe(true);
    expect(new Set(dataset.map((d) => d.call.customerTimezone)).size).toBe(7);
    expect(dataset.every((d) => new Date(d.call.startedAt).getUTCMonth() === 2 || new Date(d.call.startedAt).getUTCMonth() === 3)).toBe(true);
  });

  it("has noise family A never adds", () => {
    const text = dataset.flatMap((d) => d.call.turns.flatMap((t) => (t.speaker === "system" ? [] : [t.text]))).join("\n");
    expect(text).toMatch(/\bRs [\d,]+\/-/);
    expect(text).toMatch(/\bINR \d+/);
    expect(text).toMatch(/\b(\w+) \1\b/i);
  });
});
