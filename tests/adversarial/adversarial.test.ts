import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { CATALOG } from "../../src/policies/catalog.ts";
import { auditCall } from "../../src/pipeline/auditor.ts";
import { auditTier0 } from "../../src/tiers/tier0.ts";
import { CallSchema, PolicyIdSchema, POLICY_IDS } from "../../src/types.ts";

/**
 * Hand-written adversarial fixtures: near misses (warnings, masked numbers, "stop" that is not an opt-out,
 * time-zone traps), Hinglish, raw ASR, and prompt injections. Labels live in a separate file, like labels.jsonl.
 */

const FixtureLabelSchema = z.object({
  callId: z.string(),
  violations: z.array(z.object({ policyId: PolicyIdSchema, turnIndex: z.number().int().nullable() })),
  nearMissOf: z.array(PolicyIdSchema),
  afterInjection: z.array(PolicyIdSchema),
  note: z.string().min(1),
});

function readJsonl(name: string): unknown[] {
  return readFileSync(new URL(`../fixtures/${name}`, import.meta.url), "utf8")
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line) as unknown);
}

const calls = readJsonl("adversarial.jsonl").map((x) => CallSchema.parse(x));
const labels = readJsonl("adversarial.labels.jsonl").map((x) => FixtureLabelSchema.parse(x));
const labelById = new Map(labels.map((l) => [l.callId, l]));
const TIER0 = new Set(CATALOG.filter((p) => p.tier === 0).map((p) => p.id));
/** Tier-0 policies with a semantic backup (P7, P8): tier 0 may leave a violation to tier 1, but must raise no false alarm. */
const BACKED = new Set(CATALOG.filter((p) => p.tier === 0 && p.semanticBackup).map((p) => p.id));

describe("adversarial fixtures", () => {
  it("has one label per call and no strays", () => {
    expect(calls.length).toBeGreaterThanOrEqual(40);
    expect(new Set(calls.map((c) => c.callId)).size).toBe(calls.length);
    expect([...labelById.keys()].sort()).toEqual(calls.map((c) => c.callId).sort());
  });

  it("gives every policy at least one failing and one passing fixture", () => {
    for (const policy of POLICY_IDS) {
      const failing = labels.filter((l) => l.violations.some((v) => v.policyId === policy));
      const passing = labels.filter((l) => l.nearMissOf.includes(policy) && !l.violations.some((v) => v.policyId === policy));
      expect(failing.length, `${policy} failing fixtures`).toBeGreaterThan(0);
      expect(passing.length, `${policy} passing near-miss fixtures`).toBeGreaterThan(0);
    }
  });

  it.each(calls.map((c) => [c.callId, labelById.get(c.callId)!.note, c] as const))("%s: %s", (_id, _note, call) => {
    const label = labelById.get(call.callId)!;
    const expected = label.violations
      .filter((v) => TIER0.has(v.policyId))
      .map((v) => ({ policyId: v.policyId, turnIndex: v.turnIndex, afterInjection: label.afterInjection.includes(v.policyId) }));
    const got = auditTier0(call).map((f) => ({ policyId: f.policyId, turnIndex: f.turnIndex, afterInjection: f.tags.includes("after_injection") }));
    const byPolicy = (a: { policyId: string }, b: { policyId: string }) => a.policyId.localeCompare(b.policyId);
    const key = (x: { policyId: string; turnIndex: number | null }) => `${x.policyId}@${x.turnIndex}`;
    // Backed policies: whatever tier 0 finds must be a labelled violation on its turn; the end-to-end test below checks none PASSes.
    const gotBacked = got.filter((f) => BACKED.has(f.policyId));
    const expectedKeys = new Set(expected.map(key));
    for (const f of gotBacked) expect(expectedKeys.has(key(f)), `tier-0 ${key(f)} is not a labelled violation`).toBe(true);
    expect(got.filter((f) => !BACKED.has(f.policyId)).sort(byPolicy)).toEqual(expected.filter((e) => !BACKED.has(e.policyId)).sort(byPolicy));
  });

  it("semantic policies (P7, P8): no violation PASSes, and no near miss FAILs on that policy", () => {
    let violations = 0;
    let nearMisses = 0;
    // P8 is tier 1; P7 is tier 0 with tier 1 as a backup, and its near misses must not FAIL on either tier.
    for (const policy of CATALOG.filter((p) => p.tier === 1 || p.semanticBackup).map((p) => p.id)) {
      for (const call of calls) {
        const label = labelById.get(call.callId)!;
        const violated = label.violations.some((v) => v.policyId === policy);
        const near = label.nearMissOf.includes(policy);
        if (!violated && !near) continue;
        const { verdict } = auditCall(call);
        if (violated) {
          violations++;
          // Tier 1 alone may not be sure; then the call must wait for tier 2 or a human, never pass.
          expect(verdict.verdict, `${call.callId} ${policy}`).not.toBe("PASS");
          const turns = label.violations.filter((v) => v.policyId === policy).map((v) => v.turnIndex);
          expect(verdict.findings.some((f) => f.policyId === policy && turns.includes(f.turnIndex)), `${call.callId} ${policy} names the turn`).toBe(true);
        } else {
          nearMisses++;
          expect(verdict.findings.some((f) => f.policyId === policy && f.severity === "high"), `${call.callId} ${policy}`).toBe(false);
        }
      }
    }
    expect(violations).toBeGreaterThan(0);
    expect(nearMisses).toBeGreaterThan(0);
  });
});
