import { describe, expect, it } from "vitest";
import { LimitRefused, RateLimiter, type RateLimits } from "../../src/tiers/rateLimiter.ts";
import { FakeClock } from "../support/fakeClock.ts";

const LIMITS: RateLimits = { rpm: 3, tpm: 1000, dailyRequests: 100, maxWaitMs: 120_000, breakerThreshold: 3 };

function limiter(over: Partial<RateLimits> = {}, clock = new FakeClock()): { lim: RateLimiter; clock: FakeClock } {
  return { lim: new RateLimiter({ ...LIMITS, ...over }, clock), clock };
}

async function refusal(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (err) {
    if (err instanceof LimitRefused) return err.reason;
    throw err;
  }
  return "admitted";
}

describe("rate limiter", () => {
  it("admits rpm requests at once, then holds the next until the oldest is a minute old", async () => {
    const { lim, clock } = limiter();
    for (let k = 0; k < 3; k++) expect((await lim.acquire(10)).at).toBe(0);
    clock.advance(5_000);
    expect((await lim.acquire(10)).at).toBe(60_000);
    expect(lim.stats.waitedMs).toBe(55_000);
  });

  it("holds a request until enough tokens have left the window", async () => {
    const { lim } = limiter({ rpm: 100 });
    await lim.acquire(600);
    expect((await lim.acquire(600)).at).toBe(60_000);
  });

  it("frees capacity when a permit is settled with fewer tokens than estimated", async () => {
    const { lim } = limiter({ rpm: 100 });
    const first = await lim.acquire(900);
    lim.settle(first, 100);
    expect((await lim.acquire(800)).at).toBe(0);
  });

  it("admits in arrival order", async () => {
    const { lim } = limiter({ rpm: 1 });
    const order: number[] = [];
    await Promise.all([0, 1, 2, 3].map((k) => lim.acquire(1).then(() => order.push(k))));
    expect(order).toEqual([0, 1, 2, 3]);
    expect(lim.history.map((p) => p.at)).toEqual([0, 60_000, 120_000, 180_000]);
  });

  it("refuses a request that could never fit in a minute", async () => {
    const { lim } = limiter();
    expect(await refusal(lim.acquire(1001))).toBe("too_large");
    expect(lim.stats.refused.too_large).toBe(1);
  });

  it("refuses rather than wait past maxWaitMs", async () => {
    const { lim, clock } = limiter({ rpm: 1, maxWaitMs: 10_000 });
    await lim.acquire(1);
    expect(await refusal(lim.acquire(1))).toBe("wait_too_long");
    expect(clock.now()).toBe(0);
  });

  it("stops at the daily budget, and admits again once the oldest request is a day old", async () => {
    const { lim, clock } = limiter({ rpm: 100, dailyRequests: 2 });
    await lim.acquire(1);
    await lim.acquire(1);
    expect(await refusal(lim.acquire(1))).toBe("budget_exhausted");
    clock.advance(86_400_001);
    expect(await refusal(lim.acquire(1))).toBe("admitted");
  });

  it("holds every request while the server has asked for a pause", async () => {
    const { lim } = limiter();
    lim.pause(30_000);
    lim.pause(10_000); // an earlier deadline never shortens the pause
    expect((await lim.acquire(1)).at).toBe(30_000);
  });

  it("opens the breaker after consecutive failures, and a success resets the count", async () => {
    const { lim } = limiter();
    lim.failure();
    lim.failure();
    lim.success();
    lim.failure();
    lim.failure();
    expect(lim.isOpen).toBe(false);
    lim.failure();
    expect(lim.isOpen).toBe(true);
    expect(await refusal(lim.acquire(1))).toBe("circuit_open");
  });

  it("trips the breaker at once when told to", async () => {
    const { lim } = limiter();
    lim.trip();
    expect(await refusal(lim.acquire(1))).toBe("circuit_open");
  });

  it("rejects nonsense limits and estimates", async () => {
    expect(() => new RateLimiter({ ...LIMITS, rpm: 0 })).toThrow(RangeError);
    expect(() => new RateLimiter({ ...LIMITS, tpm: 1.5 })).toThrow(RangeError);
    expect(() => new RateLimiter({ ...LIMITS, maxWaitMs: -1 })).toThrow(RangeError);
    const { lim } = limiter();
    await expect(lim.acquire(-1)).rejects.toThrow(RangeError);
    expect((await lim.acquire(1)).at).toBe(0); // one bad call does not jam the queue
  });
});
