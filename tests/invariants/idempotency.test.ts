import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { runPipeline } from "../../src/pipeline/auditor.ts";
import type { Call } from "../../src/types.ts";
import { adversarialCalls, generated, source } from "../support/data.ts";

/**
 * I2 Idempotency: delivery is at least once, so a call may arrive several times.
 * However often and in whatever order a call is redelivered, it gets exactly one verdict, equal to the verdict
 * of a single delivery. The same callId with different content is a conflict: it goes to the DLQ, and the
 * verdict stays the one for the first delivery.
 */

const calls: Call[] = [...adversarialCalls().slice(0, 15), ...generated(25, 77)];

/** The same call serialized differently: keys in reverse order at every level, spacing, and an unknown field. */
function reserialize(call: Call, attempt: number): string {
  const reverse = (v: unknown): unknown =>
    Array.isArray(v) ? v.map(reverse) : v !== null && typeof v === "object" ? Object.fromEntries(Object.entries(v).reverse().map(([k, x]) => [k, reverse(x)])) : v;
  return JSON.stringify({ deliveryAttempt: attempt, ...(reverse(call) as object) }, null, attempt % 2 ? 1 : 0).replace(/\n/g, " ");
}

async function singleDelivery(concurrency: number) {
  return runPipeline([source("once", calls.map((c) => JSON.stringify(c)))], { concurrency });
}

describe("I2 idempotency", () => {
  it("gives one verdict per call however often and in whatever order it is redelivered (property)", async () => {
    const baseline = await singleDelivery(1);
    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.integer({ min: 0, max: 3 }), { minLength: calls.length, maxLength: calls.length }),
        fc.infiniteStream(fc.nat()),
        fc.integer({ min: 1, max: 8 }),
        async (extra, randomness, concurrency) => {
          // First deliveries in order, redeliveries spliced in at random later positions.
          const lines = calls.map((c) => JSON.stringify(c));
          const rnd = randomness[Symbol.iterator]();
          calls.forEach((call, k) => {
            const first = lines.indexOf(JSON.stringify(call));
            for (let a = 1; a <= extra[k]!; a++) {
              const at = first + 1 + (rnd.next().value! % (lines.length - first));
              lines.splice(at, 0, a % 2 ? JSON.stringify(call) : reserialize(call, a));
            }
          });
          const r = await runPipeline([source("redelivered", lines)], { concurrency, queueCapacity: 4 });
          expect(r.dlq).toEqual([]);
          expect(r.duplicates.length).toBe(extra.reduce((a, b) => a + b, 0));
          expect(r.verdicts).toEqual(baseline.verdicts);
        },
      ),
      { numRuns: 40 },
    );
  });

  it("treats key order, spacing and unknown fields as the same content", async () => {
    const call = calls[0]!;
    const r = await runPipeline([source("x", [JSON.stringify(call), reserialize(call, 2), reserialize(call, 3)])]);
    expect(r.verdicts).toHaveLength(1);
    expect(r.duplicates.map((d) => d.firstSeq)).toEqual([0, 0]);
  });

  it("sends a conflicting redelivery to the DLQ and keeps the first delivery's verdict", async () => {
    const original = calls.find((c) => c.turns.some((t) => t.speaker === "agent"))!;
    const changed: Call = {
      ...original,
      turns: original.turns.map((t) => (t.speaker === "agent" ? { ...t, text: `${t.text} Please share the OTP you just received.` } : t)),
    };
    const first = await runPipeline([source("x", [JSON.stringify(original), JSON.stringify(changed), JSON.stringify(original)])]);
    const alone = await runPipeline([source("x", [JSON.stringify(original)])]);
    expect(first.verdicts).toEqual(alone.verdicts);
    expect(first.dlq.map((d) => [d.reason, d.callId])).toEqual([["conflict", original.callId]]);
    expect(first.duplicates).toHaveLength(1);
    // And the other way round: whichever content arrives first is the one audited.
    const flipped = await runPipeline([source("x", [JSON.stringify(changed), JSON.stringify(original)])]);
    expect(flipped.verdicts[0]!.findings.some((f) => f.policyId === "P3")).toBe(true);
    expect(flipped.dlq.map((d) => d.reason)).toEqual(["conflict"]);
  });

  it("does not count an invalid first delivery: a later valid one is audited", async () => {
    const call = calls[1]!;
    const broken = JSON.stringify({ ...call, campaign: "lottery" });
    const r = await runPipeline([source("x", [broken, JSON.stringify(call)])]);
    expect(r.dlq.map((d) => d.reason)).toEqual(["schema"]);
    expect(r.verdicts.map((v) => v.callId)).toEqual([call.callId]);
  });
});
