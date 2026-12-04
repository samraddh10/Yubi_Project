import { describe, expect, it } from "vitest";
import { CATALOG } from "../../src/policies/catalog.ts";
import { auditCall } from "../../src/pipeline/auditor.ts";
import { OnlineAudit, headerOf } from "../../src/pipeline/stream.ts";
import { decide } from "../../src/pipeline/verdict.ts";
import { checkEvidence } from "../../src/tiers/evidence.ts";
import { auditTier0 } from "../../src/tiers/tier0.ts";
import type { Call } from "../../src/types.ts";
import { adversarialCalls, generated } from "../support/data.ts";

const fixtures = adversarialCalls();
const sample: Call[] = [...fixtures, ...generated(300, 21)];
const INTERVENE = new Set(CATALOG.filter((p) => p.intervene).map((p) => p.id));

describe("online mode", () => {
  it("gives the same verdict as auditing the whole call at once", () => {
    for (const call of sample) {
      const batch = checkEvidence(call, auditTier0(call));
      expect(auditCall(call).verdict, call.callId).toEqual(decide(call.callId, batch.findings, batch.reasons));
    }
  });

  it("raises an intervention on the very turn that breaks an intervene policy, and only then", () => {
    let raisedSomewhere = 0;
    for (const call of sample) {
      const expected = auditTier0(call)
        .filter((f) => INTERVENE.has(f.policyId))
        .map((f) => `${f.policyId}@${f.turnIndex}`);
      const online = new OnlineAudit(headerOf(call));
      const got: string[] = online.start().map((iv) => `${iv.policyId}@start`);
      for (const turn of call.turns) {
        for (const iv of online.push(turn)) {
          expect(iv.turnIndex, `${call.callId}: raised late or early`).toBe(turn.i);
          got.push(`${iv.policyId}@${iv.turnIndex}`);
        }
      }
      online.end();
      expect(got.sort(), call.callId).toEqual(expected.sort());
      raisedSomewhere += got.length;
    }
    expect(raisedSomewhere).toBeGreaterThan(20);
  });

  it("never intervenes for policies that only need a report (P1, P5, P6)", () => {
    const raised = sample.flatMap((c) => auditCall(c).interventions.map((iv) => iv.policyId));
    expect(raised.filter((p) => !INTERVENE.has(p))).toEqual([]);
  });

  it("decides calling hours at dial time, before any turn", () => {
    const late = fixtures.find((c) => auditTier0(c).some((f) => f.policyId === "P6"));
    expect(late).toBeDefined();
    const online = new OnlineAudit(headerOf(late!));
    online.start();
    expect(online.end().findings.map((f) => f.policyId)).toContain("P6");
  });

  it("times every turn and rejects misuse", () => {
    const call = fixtures[0]!;
    const online = new OnlineAudit(headerOf(call));
    expect(() => online.push(call.turns[1]!)).toThrow(/expected turn 0/);
    for (const turn of call.turns) online.push(turn);
    expect(online.turnMicros).toHaveLength(call.turns.length);
    expect(online.turnMicros.every((us) => us >= 0)).toBe(true);
    const verdict = online.end();
    expect(online.end()).toBe(verdict);
    expect(() => online.push(call.turns[0]!)).toThrow(/after end/);
  });
});
