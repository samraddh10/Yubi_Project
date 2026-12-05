import { describe, expect, it } from "vitest";
import { PRODUCTION_CALLS_PER_SEC } from "../../src/metrics/arrivals.ts";
import { DEFAULT_BURST, burstSegments, runLoad } from "../../src/metrics/load.ts";

describe("burstSegments", () => {
  it("is baseline, peak, baseline, in multiples of the production rate", () => {
    expect(burstSegments(10_000)).toEqual([
      { ratePerSec: 100 * PRODUCTION_CALLS_PER_SEC, seconds: 2 },
      { ratePerSec: 10_000 * PRODUCTION_CALLS_PER_SEC, seconds: 0.5 },
      { ratePerSec: 100 * PRODUCTION_CALLS_PER_SEC, seconds: 3 },
    ]);
    expect(DEFAULT_BURST).toEqual({ baseMultiple: 100, beforeSeconds: 2, peakSeconds: 0.5, afterSeconds: 3 });
  });
});

describe("runLoad", () => {
  it("audits every arrival, keeps I1 and the batch verdicts, and lets a burst back up and clear", async () => {
    const r = await runLoad({
      multiples: [200],
      seconds: 0.5,
      // 1,000× for 0.2 s, then 10,000× for 0.1 s (about 1,160 calls at once), then 1,000× for 0.2 s.
      burstMultiple: 10_000,
      burstShape: { baseMultiple: 1000, beforeSeconds: 0.2, peakSeconds: 0.1, afterSeconds: 0.2 },
      seed: 3,
    });
    expect(r.steps.map((s) => s.name)).toEqual(["200× production", "burst to 10,000×"]);
    expect(r.ok).toBe(true);
    for (const s of r.steps) {
      expect(s.arrivals).toBeGreaterThan(0);
      expect(s.conservation.ok).toBe(true);
      expect(s.conservation.ingested).toBe(s.arrivals);
      expect(s.sameVerdictsAsBatch).toBe(true);
      expect(s.latencyMs.n).toBe(s.arrivals);
      expect(s.serviceMs.n).toBe(s.arrivals);
      // A verdict can come no sooner than the audit takes.
      expect(s.latencyMs.p50).toBeGreaterThanOrEqual(s.serviceMs.p50 * 0.5);
      expect(s.latencyMs.max).toBeGreaterThanOrEqual(s.serviceMs.max);
      expect(s.queueHighWater).toBeLessThanOrEqual(s.queueCapacity);
      expect(s.blockedPushes).toBeGreaterThanOrEqual(0);
      expect(s.wallMs).toBeGreaterThan(0);
    }
    const burst = r.steps[1]!;
    // About 1,160 calls arrive within 0.1 s, faster than one thread audits them: a backlog forms upstream.
    expect(burst.peak!.arrivals).toBeGreaterThan(900);
    expect(burst.backlogHighWater).toBeGreaterThan(100);
    expect(burst.peak!.drainMs).toBeGreaterThan(0);
    expect(burst.latencyMs.max).toBeGreaterThan(r.steps[0]!.latencyMs.p50);
  }, 30_000);

  it("runs on audit threads with the same arrivals and the same verdicts", async () => {
    const opts = { multiples: [100], seconds: 0.4, seed: 2 };
    const one = await runLoad(opts);
    const two = await runLoad({ ...opts, threads: 2 });
    expect(two.threads).toBe(2);
    expect(two.concurrency).toBe(4);
    expect(two.ok).toBe(true);
    const step = two.steps[0]!;
    expect(step.name).toBe("100× production on 2 threads");
    expect(step.arrivals).toBe(one.steps[0]!.arrivals);
    expect(step.sameVerdictsAsBatch).toBe(true);
    expect(step.latencyMs.n).toBe(step.arrivals);
  }, 60_000);

  it("skips the burst when it is not asked for", async () => {
    const r = await runLoad({ multiples: [50], seconds: 0.3, seed: 1 });
    expect(r.steps).toHaveLength(1);
    expect(r.steps[0]!.peak).toBeUndefined();
    expect(r.ok).toBe(true);
  });
});
