import { describe, expect, it } from "vitest";
import { COLLECTIONS_WINDOW } from "../../src/generator/familyA.ts";
import { ALL_FAMILIES, FAMILIES, generateCalls } from "../../src/generator/generate.ts";
import { localMinuteOfDay } from "../../src/generator/time.ts";
import { CallSchema, LabelSchema, POLICY_IDS } from "../../src/types.ts";

const sample = (n: number, seed: number) => [...generateCalls({ n, seed, family: "D" })];

describe("family D (held-out set for R8)", () => {
  it("is generated only when asked for: the default sample and bench still mix A, B and C", () => {
    expect(FAMILIES).toEqual(["A", "B", "C"]);
    expect(ALL_FAMILIES).toEqual(["A", "B", "C", "D"]);
  });

  it("is deterministic and schema-valid, with ids and labels marked D", () => {
    const a = sample(400, 9);
    expect(JSON.stringify(sample(400, 9))).toBe(JSON.stringify(a));
    expect(JSON.stringify(sample(400, 10))).not.toBe(JSON.stringify(a));
    for (const { call, label } of a) {
      expect(() => CallSchema.parse(call)).not.toThrow();
      expect(() => LabelSchema.parse(label)).not.toThrow();
      expect(call.callId).toMatch(/^D9-\d{6}$/);
      expect(label.family).toBe("D");
    }
  });

  it("plants every policy, each on an agent turn (P6 on the call), and every near miss", () => {
    const calls = sample(2000, 3);
    const planted = new Map<string, number>();
    const near = new Map<string, number>();
    for (const { call, label } of calls) {
      for (const v of label.violations) {
        planted.set(v.policyId, (planted.get(v.policyId) ?? 0) + 1);
        if (v.policyId === "P6") expect(v.turnIndex).toBeNull();
        else expect(call.turns[v.turnIndex!]!.speaker).toBe("agent");
      }
      for (const p of label.nearMissOf) near.set(p, (near.get(p) ?? 0) + 1);
    }
    for (const p of POLICY_IDS) {
      expect(planted.get(p) ?? 0).toBeGreaterThan(60);
      expect(near.get(p) ?? 0).toBeGreaterThan(15);
    }
  });

  it("labels P6 by the customer's local time, for collections calls only", () => {
    for (const { call, label } of sample(2000, 4)) {
      const local = localMinuteOfDay(Date.parse(call.startedAt), call.customerTimezone);
      const outside = local < COLLECTIONS_WINDOW.startMinute || local >= COLLECTIONS_WINDOW.endMinute;
      expect(label.violations.some((v) => v.policyId === "P6")).toBe(call.campaign === "collections" && outside);
    }
  });

  it("keeps every verify_identity result a success or a failure, and opens every call with the agent", () => {
    for (const { call } of sample(500, 5)) {
      expect(call.turns[0]!.speaker).toBe("agent");
      for (const t of call.turns) if (t.speaker === "system") expect(["success", "failure"]).toContain(t.result);
    }
  });
});
