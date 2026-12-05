import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { auditCall, runPipeline, type WorkItem } from "../../src/pipeline/auditor.ts";
import { InMemoryQueue } from "../../src/pipeline/inMemoryQueue.ts";
import type { Queue } from "../../src/pipeline/queue.ts";
import { countRecords, foreignLines, generated, sampleSources, source } from "../support/data.ts";

/**
 * I1 Conservation: every ingested record ends in exactly one outcome, so
 * ingested = verdicts + DLQ + duplicates, whatever the input and whatever the concurrency.
 * The count of ingested records is taken here independently, from the input lines.
 */

function expectBalanced(r: Awaited<ReturnType<typeof runPipeline>>, records: number): void {
  expect(r.conservation.ok, JSON.stringify(r.conservation)).toBe(true);
  expect(r.conservation.ingested).toBe(records);
  expect(r.verdicts.length + r.dlq.length + r.duplicates.length).toBe(records);
  const seqs = [...r.dlq.map((d) => d.seq), ...r.duplicates.map((d) => d.seq)];
  expect(new Set(seqs).size).toBe(seqs.length);
}

describe("I1 conservation", () => {
  it.each([1, 4, 16])("holds on the sample run at concurrency %i", async (concurrency) => {
    const sources = sampleSources(500, 42);
    const r = await runPipeline(sources, { concurrency, queueCapacity: 8 });
    expectBalanced(r, countRecords(sources));
    expect(r.dlq.length).toBeGreaterThan(10);
    expect(r.duplicates.length).toBe(2);
  });

  const pool = generated(12, 8).map((c) => JSON.stringify(c));
  const conflicting = pool.map((line) => line.replace(/"endedBy":"(agent|customer|system)"/, (_, e: string) => `"endedBy":"${e === "agent" ? "customer" : "agent"}"`));
  const line: fc.Arbitrary<string> = fc.oneof(
    fc.constantFrom(...pool), // valid, and repeated picks are redeliveries
    fc.constantFrom(...conflicting), // same callIds, different content
    fc.string({ maxLength: 40 }), // garbage, sometimes blank
    fc.json(), // valid JSON of the wrong shape
    fc.constantFrom(...pool).chain((l) => fc.nat(l.length).map((k) => l.slice(0, k))), // truncated records
  );

  it("holds on any mix of valid, duplicate, conflicting, malformed and blank lines (property)", async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(line, { maxLength: 40 }), fc.integer({ min: 1, max: 8 }), async (lines, concurrency) => {
        const sources = [source("mix", lines)];
        const r = await runPipeline(sources, { concurrency, queueCapacity: 3 });
        expectBalanced(r, countRecords(sources));
        // One verdict per distinct callId among the valid deliveries.
        expect(new Set(r.verdicts.map((v) => v.callId)).size).toBe(r.verdicts.length);
      }),
      { numRuns: 150 },
    );
  });

  it("holds with records in other formats: what the adapter maps gets a verdict, what it cannot map reaches the DLQ with a reason", async () => {
    const foreign = foreignLines();
    const sources = [...sampleSources(100, 5), source("foreign", [...foreign, ...foreign])];
    const r = await runPipeline(sources, { concurrency: 4 });
    expectBalanced(r, countRecords(sources));
    const refused = r.dlq.filter((d) => d.source === "foreign");
    expect(refused.length).toBe(10);
    for (const d of refused) expect(d.detail).toMatch(/^adapter: /);
    // The second copy of each mapped call is a redelivery of the same content.
    expect(r.duplicates.filter((d) => d.source === "foreign").length).toBe(foreign.length - 5);
    expect(r.verdicts.filter((v) => v.input !== undefined).length).toBe(foreign.length - 5);
  });

  it("holds when the auditor throws: those calls go to the DLQ and the run goes on", async () => {
    const sources = sampleSources(200, 3);
    let n = 0;
    const r = await runPipeline(sources, {
      concurrency: 4,
      audit: (call) => {
        if (n++ % 7 === 0) throw new Error("tier crashed");
        return auditCall(call);
      },
    });
    expectBalanced(r, countRecords(sources));
    expect(r.dlq.filter((d) => d.reason === "audit_error").length).toBeGreaterThan(25);
    expect(r.dlq.find((d) => d.reason === "audit_error")).toMatchObject({ detail: "tier crashed" });
  });

  it("is detected when a record is lost: a queue that drops work breaks the ledger", async () => {
    class LossyQueue implements Queue<WorkItem> {
      private readonly inner = new InMemoryQueue<WorkItem>(8);
      private pushes = 0;
      dropped = 0;
      get size() {
        return this.inner.size;
      }
      async push(item: WorkItem) {
        if (++this.pushes % 10 === 0) {
          this.dropped++;
          return;
        }
        await this.inner.push(item);
      }
      pop() {
        return this.inner.pop();
      }
      close() {
        this.inner.close();
      }
    }
    const queue = new LossyQueue();
    const r = await runPipeline(sampleSources(100, 1), { queue });
    expect(queue.dropped).toBeGreaterThan(5);
    expect(r.conservation.ok).toBe(false);
    expect(r.conservation.missingCount).toBe(queue.dropped);
  });
});
