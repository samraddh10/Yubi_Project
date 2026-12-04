import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { LimitRefused, RateLimiter, type Permit, type RateLimits } from "../../src/tiers/rateLimiter.ts";
import { FakeClock } from "../support/fakeClock.ts";

/**
 * I9 Rate-limit safety: on a fake clock, whatever the arrival pattern, burst sizes, token estimates and server
 * pauses, the requests the limiter admits never exceed the requests-per-minute or tokens-per-minute limit in
 * any 60-second window, nor the daily budget in any 24 hours. Every request is either admitted or refused
 * with a reason; none is lost.
 */

const MINUTE = 60_000;
const DAY = 86_400_000;

/** The worst window: for each admission, everything admitted in the window that ends at it. */
function worst(history: readonly Permit[], span: number): { count: number; tokens: number } {
  let count = 0;
  let tokens = 0;
  for (const end of history) {
    let c = 0;
    let t = 0;
    for (const p of history) {
      if (p.at > end.at - span && p.at <= end.at) {
        c++;
        t += p.tokens;
      }
    }
    count = Math.max(count, c);
    tokens = Math.max(tokens, t);
  }
  return { count, tokens };
}

const limitsArb: fc.Arbitrary<RateLimits> = fc.record({
  rpm: fc.integer({ min: 1, max: 12 }),
  tpm: fc.integer({ min: 100, max: 5_000 }),
  dailyRequests: fc.integer({ min: 1, max: 60 }),
  maxWaitMs: fc.integer({ min: 0, max: 5 * MINUTE }),
  breakerThreshold: fc.constant(1_000),
});

const stepArb = fc.record({
  /** Time before this step's burst arrives. */
  gapMs: fc.integer({ min: 0, max: 3 * MINUTE }),
  /** Requests arriving together. */
  burst: fc.array(fc.integer({ min: 0, max: 6_000 }), { minLength: 1, maxLength: 6 }),
  /** A retry-after the server sent, relative to now. */
  pauseMs: fc.option(fc.integer({ min: 0, max: 2 * MINUTE }), { nil: undefined }),
});

describe("I9 rate-limit safety", () => {
  it("never exceeds rpm, tpm or the daily budget in any window", async () => {
    let runsThatWaited = 0;
    let runsWithRefusals = 0;
    await fc.assert(
      fc.asyncProperty(limitsArb, fc.array(stepArb, { minLength: 1, maxLength: 25 }), async (limits, steps) => {
        const clock = new FakeClock();
        const lim = new RateLimiter(limits, clock);
        let asked = 0;
        let refused = 0;
        for (const step of steps) {
          clock.advance(step.gapMs);
          if (step.pauseMs !== undefined) lim.pause(clock.now() + step.pauseMs);
          const results = await Promise.allSettled(step.burst.map((tokens) => lim.acquire(tokens)));
          for (const r of results) {
            asked++;
            if (r.status === "rejected") {
              expect(r.reason).toBeInstanceOf(LimitRefused);
              refused++;
            }
          }
        }
        expect(lim.history.length + refused).toBe(asked);
        if (lim.stats.waitedMs > 0) runsThatWaited++;
        if (refused > 0) runsWithRefusals++;
        const minute = worst(lim.history, MINUTE);
        expect(minute.count).toBeLessThanOrEqual(limits.rpm);
        expect(minute.tokens).toBeLessThanOrEqual(limits.tpm);
        expect(worst(lim.history, DAY).count).toBeLessThanOrEqual(limits.dailyRequests);
        // Admission times never run backwards.
        for (let k = 1; k < lim.history.length; k++) expect(lim.history[k]!.at).toBeGreaterThanOrEqual(lim.history[k - 1]!.at);
      }),
      { numRuns: 300 },
    );
    // The property is only worth something if the limiter was actually pushed: it made requests wait, and refused some.
    expect(runsThatWaited).toBeGreaterThan(30);
    expect(runsWithRefusals).toBeGreaterThan(30);
  });

  it("never admits a request during a server pause", async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(fc.integer({ min: 1, max: 5 * MINUTE }), { minLength: 1, maxLength: 10 }), async (pauses) => {
        const clock = new FakeClock();
        const lim = new RateLimiter({ rpm: 1_000, tpm: 1_000_000, dailyRequests: 1_000, maxWaitMs: 10 * MINUTE, breakerThreshold: 1_000 }, clock);
        for (const ms of pauses) {
          const until = clock.now() + ms;
          lim.pause(until);
          expect((await lim.acquire(1)).at).toBeGreaterThanOrEqual(until);
        }
      }),
    );
  });
});
