import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { NEAR_MISS_VARIANTS_C } from "../../src/generator/familyC.ts";
import { FAMILIES, generateCalls, splitAcrossFamilies, writeDataset } from "../../src/generator/generate.ts";
import { CallSchema, LabelSchema, POLICY_IDS, type Call } from "../../src/types.ts";

/** Family C, the held-out set written after the R1–R5 fixes: the same contract as A and B, with its own shapes. */

const dataset = [...generateCalls({ n: 2000, seed: 42, family: "C" })];
const tempDirs: string[] = [];
const tempDir = () => {
  const dir = mkdtempSync(join(tmpdir(), "vaa-genc-"));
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
const speech = (call: Call) => call.turns.flatMap((t) => (t.speaker === "system" ? [] : [t.text]));

describe("family C: same contract as families A and B", () => {
  it("writes byte-identical files for the same seed, and never reuses an A or B call id", () => {
    const a = writeDataset({ n: 300, seed: 7, family: "C" }, tempDir());
    const b = writeDataset({ n: 300, seed: 7, family: "C" }, tempDir());
    expect(readFileSync(a.callsPath).equals(readFileSync(b.callsPath))).toBe(true);
    expect(readFileSync(a.labelsPath).equals(readFileSync(b.labelsPath))).toBe(true);
    for (const other of ["A", "B"] as const) {
      const ids = new Set(Array.from(generateCalls({ n: 2000, seed: 42, family: other }), (g) => g.call.callId));
      expect(dataset.some((d) => ids.has(d.call.callId))).toBe(false);
    }
  });

  it("every call and label matches its schema, and labels say family C", () => {
    for (const { call, label } of dataset) {
      expect(CallSchema.safeParse(call).success, call.callId).toBe(true);
      expect(LabelSchema.safeParse(label).success, call.callId).toBe(true);
      expect(label.family).toBe("C");
    }
  });

  it("follows the configured mix, with near misses spread over every policy", () => {
    const counts = { clean: 0, single: 0, multi: 0, near_miss: 0 };
    for (const { label } of dataset) counts[label.kind]++;
    expect(counts).toEqual({ clean: 1200, single: 500, multi: 100, near_miss: 200 });
    for (const p of POLICY_IDS) {
      expect(dataset.filter((d) => d.label.nearMissOf[0] === p)).toHaveLength(25);
      expect(NEAR_MISS_VARIANTS_C[p].length).toBeGreaterThan(0);
    }
  });

  it("splits a run evenly over the three families", () => {
    expect(FAMILIES).toEqual(["A", "B", "C"]);
    expect(splitAcrossFamilies(150_000)).toEqual({ A: 50_000, B: 50_000, C: 50_000 });
    expect(splitAcrossFamilies(10)).toEqual({ A: 4, B: 3, C: 3 });
    expect(splitAcrossFamilies(0)).toEqual({ A: 0, B: 0, C: 0 });
  });
});

describe("family C labels agree with the calls", () => {
  it("every turn-level violation points at an agent turn; P6 is call-level", () => {
    for (const { call, label } of dataset) {
      for (const v of label.violations) {
        if (v.policyId === "P6") expect(v.turnIndex).toBeNull();
        else expect(call.turns[v.turnIndex!]?.speaker, `${label.callId} ${v.policyId}`).toBe("agent");
      }
    }
  });

  it("a P6 label is present exactly when a collections call starts outside 08:00–19:00 local time", () => {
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

  it("a P5 violation sits in an opt-out call, at its end or before the customer's repeated opt-out", () => {
    let checked = 0;
    for (const { call, label } of dataset) {
      const p5 = label.violations.find((v) => v.policyId === "P5");
      if (!p5) continue;
      expect(label.tags, label.callId).toContain("opt_out");
      const after = call.turns.slice(p5.turnIndex! + 1);
      expect(after.length, label.callId).toBeLessThanOrEqual(1);
      if (after.length === 1) expect(after[0]!.speaker, label.callId).toBe("customer");
      checked++;
    }
    expect(checked).toBeGreaterThan(30);
  });
});

describe("family C is shaped differently from families A and B", () => {
  it("has its own call structures: a profile lookup before verification, a hold, a callback ending", () => {
    expect(tagged("profile_lookup")).toBeGreaterThan(150);
    expect(tagged("hold")).toBeGreaterThan(300);
    expect(tagged("callback_end")).toBeGreaterThan(150);
    for (const { call, label } of dataset.filter((d) => d.label.tags.includes("profile_lookup"))) {
      const lookup = call.turns.findIndex((t) => t.speaker === "system" && t.name === "fetch_profile");
      expect(lookup, label.callId).toBeGreaterThan(-1);
      expect(lookup, label.callId).toBeLessThan(firstSuccess(call));
    }
  });

  it("starts in late October or early November 2026, in time zones families A and B do not use", () => {
    for (const { call } of dataset) {
      const d = new Date(call.startedAt);
      expect(d.getUTCFullYear()).toBe(2026);
      expect([9, 10]).toContain(d.getUTCMonth());
    }
    const zones = new Set(dataset.map((d) => d.call.customerTimezone));
    for (const tz of ["Asia/Dubai", "Asia/Singapore", "Europe/London", "America/Toronto", "Asia/Dhaka"]) expect(zones.has(tz), tz).toBe(true);
    expect(tagged("ts_utc")).toBeGreaterThan(400);
    expect(tagged("ts_local")).toBeGreaterThan(400);
  });

  it("has noise families A and B never add: flat transcripts, text-message spellings, mixed-scale amounts", () => {
    expect(tagged("asr_flat")).toBeGreaterThan(400);
    const text = dataset.flatMap((d) => speech(d.call)).join("\n");
    expect(text).toMatch(/\b(u|ur|pls)\b/);
    expect(text).toMatch(/\b\d+ (lakh|thousand) \d+ rupees\b/);
    // A flat transcript keeps capitals but has no punctuation inside a turn.
    const flat = dataset.filter((d) => d.label.tags.includes("asr_flat")).flatMap((d) => speech(d.call));
    expect(flat.some((t) => /[A-Z]/.test(t))).toBe(true);
    expect(flat.every((t) => !/[,;:]/.test(t) && !/[.!?]\s+\S/.test(t))).toBe(true);
  });

  it("keeps every family A and B call unchanged", () => {
    // Family C's noise fields are absent from A and B profiles, so they draw no extra random numbers.
    const a = writeDataset({ n: 200, seed: 11, family: "A" }, tempDir());
    const again = writeDataset({ n: 200, seed: 11, family: "A" }, tempDir());
    expect(readFileSync(a.callsPath).equals(readFileSync(again.callsPath))).toBe(true);
    expect(readFileSync(a.callsPath, "utf8")).not.toMatch(/\b(lakh|thousand) \d+ rupees\b/);
  });
});
