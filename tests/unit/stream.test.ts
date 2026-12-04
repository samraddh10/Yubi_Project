import { describe, expect, it } from "vitest";
import { CATALOG } from "../../src/policies/catalog.ts";
import { SEMANTIC_POLICY_IDS, type SemanticPolicyId } from "../../src/policies/exemplars.ts";
import { auditCall } from "../../src/pipeline/auditor.ts";
import { OnlineAudit, headerOf } from "../../src/pipeline/stream.ts";
import { decide } from "../../src/pipeline/verdict.ts";
import { checkEvidence } from "../../src/tiers/evidence.ts";
import { auditTier0 } from "../../src/tiers/tier0.ts";
import { defaultScorer } from "../../src/tiers/tier1Lexical.ts";
import type { Call, Finding, Verdict } from "../../src/types.ts";
import { adversarialCalls, generated } from "../support/data.ts";

const fixtures = adversarialCalls();
const sample: Call[] = [...fixtures, ...generated(300, 21)];
const INTERVENE = new Set(CATALOG.filter((p) => p.intervene).map((p) => p.id));

/**
 * The batch reading of the audit, written out separately from OnlineAudit: tier 0 over the whole call, then
 * tier 1 over the agent turns in order (a policy stops being scored once it has failed, in tier 0 from the turn
 * that broke it, or in tier 1), then every ambiguous turn of a policy that never failed goes to review.
 */
function batchVerdict(call: Call): Verdict {
  const tier0 = auditTier0(call);
  const findings: Finding[] = [...tier0];
  const reasons: string[] = [];
  const failed = new Set<SemanticPolicyId>();
  const ambiguous: Array<{ policyId: SemanticPolicyId; turnIndex: number; quote: string; margin: number }> = [];
  const semantic = new Set<string>(SEMANTIC_POLICY_IDS);
  for (const turn of call.turns) {
    for (const f of tier0) if (f.turnIndex === turn.i && f.severity === "high" && semantic.has(f.policyId)) failed.add(f.policyId as SemanticPolicyId);
    const open = SEMANTIC_POLICY_IDS.filter((p) => !failed.has(p));
    for (const hit of defaultScorer().scoreTurn(turn, open)) {
      if (hit.decision === "ambiguous") {
        ambiguous.push({ policyId: hit.policyId, turnIndex: hit.turnIndex, quote: hit.quote, margin: hit.score.margin });
        continue;
      }
      failed.add(hit.policyId);
      findings.push({ policyId: hit.policyId, severity: "high", turnIndex: hit.turnIndex, quote: hit.quote, tier: 1, tags: [`margin:${hit.score.margin.toFixed(3)}`] });
    }
  }
  for (const a of ambiguous) {
    if (failed.has(a.policyId)) continue;
    findings.push({ policyId: a.policyId, severity: "medium", turnIndex: a.turnIndex, quote: a.quote, tier: 1, tags: ["ambiguous", `margin:${a.margin.toFixed(3)}`] });
    reasons.push(`ambiguous:${a.policyId}@${a.turnIndex}:no_tier2`);
  }
  const checked = checkEvidence(call, findings);
  return decide(call.callId, checked.findings, [...reasons, ...checked.reasons]);
}

/** A verdict with its findings and reasons in a fixed order, so two readings that emit them in different orders compare equal. */
function canonical(v: Verdict): Verdict {
  return { ...v, findings: [...v.findings].sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))), reasons: [...v.reasons].sort() };
}

describe("online mode", () => {
  it("gives the same verdict as auditing the whole call at once", () => {
    let semantic = 0;
    for (const call of sample) {
      const online = auditCall(call).verdict;
      expect(canonical(online), call.callId).toEqual(canonical(batchVerdict(call)));
      if (online.findings.some((f) => f.tier === 1)) semantic++;
    }
    expect(semantic).toBeGreaterThan(10);
  });

  it("with the semantic tier off, gives exactly the tier-0 verdict", () => {
    for (const call of sample) {
      const batch = checkEvidence(call, auditTier0(call));
      expect(auditCall(call, { semantic: null }).verdict, call.callId).toEqual(decide(call.callId, batch.findings, batch.reasons));
    }
  });

  it("raises an intervention on the very turn that breaks an intervene policy, and only then", () => {
    let raisedSomewhere = 0;
    let semanticRaised = 0;
    for (const call of sample) {
      const expected = auditCall(call)
        .verdict.findings.filter((f) => f.severity === "high" && f.tier < 2 && INTERVENE.has(f.policyId))
        .map((f) => `${f.policyId}@${f.turnIndex}`);
      semanticRaised += expected.filter((e) => e.startsWith("P7")).length;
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
    expect(semanticRaised).toBeGreaterThan(3);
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
