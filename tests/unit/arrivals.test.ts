import { describe, expect, it } from "vitest";
import { MAX_ARRIVALS, PRODUCTION_CALLS_PER_SEC, poissonArrivals, profileMs } from "../../src/metrics/arrivals.ts";

const gaps = (times: readonly number[]) => times.map((t, i) => t - (i === 0 ? 0 : times[i - 1]!));

describe("poissonArrivals", () => {
  it("is deterministic: the same seed gives the same schedule, another seed a different one", () => {
    const segments = [{ ratePerSec: 500, seconds: 2 }];
    const a = poissonArrivals(segments, 42);
    expect(poissonArrivals(segments, 42)).toEqual(a);
    expect(poissonArrivals(segments, 43)).not.toEqual(a);
  });

  it("is ascending and stays inside the profile", () => {
    const times = poissonArrivals([{ ratePerSec: 1000, seconds: 3 }], 1);
    for (let i = 1; i < times.length; i++) expect(times[i]!).toBeGreaterThanOrEqual(times[i - 1]!);
    expect(times[0]!).toBeGreaterThanOrEqual(0);
    expect(times[times.length - 1]!).toBeLessThan(3000);
  });

  it("delivers the rate: about rate × seconds arrivals, with a mean gap of 1 / rate", () => {
    const times = poissonArrivals([{ ratePerSec: 1000, seconds: 20 }], 5);
    // Poisson count: mean 20,000, SD √20,000 ≈ 141. Allow five SDs.
    expect(times.length).toBeGreaterThan(20_000 - 5 * 141);
    expect(times.length).toBeLessThan(20_000 + 5 * 141);
    const g = gaps(times);
    const meanGap = g.reduce((a, b) => a + b, 0) / g.length;
    expect(meanGap).toBeCloseTo(1, 1);
  });

  it("has exponential gaps: about e^-1 of them exceed the mean, and their CV is about 1", () => {
    const g = gaps(poissonArrivals([{ ratePerSec: 1000, seconds: 20 }], 6));
    const m = g.reduce((a, b) => a + b, 0) / g.length;
    const longer = g.filter((x) => x > m).length / g.length;
    expect(longer).toBeGreaterThan(Math.exp(-1) - 0.012);
    expect(longer).toBeLessThan(Math.exp(-1) + 0.012);
    const sd = Math.sqrt(g.reduce((a, x) => a + (x - m) ** 2, 0) / (g.length - 1));
    expect(sd / m).toBeGreaterThan(0.97);
    expect(sd / m).toBeLessThan(1.03);
  });

  it("gives Poisson counts per second: variance about equal to the mean (an even schedule would have none)", () => {
    const times = poissonArrivals([{ ratePerSec: 50, seconds: 400 }], 8);
    const counts = new Array<number>(400).fill(0);
    for (const t of times) counts[Math.floor(t / 1000)]!++;
    const m = counts.reduce((a, b) => a + b, 0) / counts.length;
    const variance = counts.reduce((a, c) => a + (c - m) ** 2, 0) / (counts.length - 1);
    expect(variance / m).toBeGreaterThan(0.8);
    expect(variance / m).toBeLessThan(1.2);
  });

  it("follows piecewise rates: nothing in a silent stretch, the peak where it belongs", () => {
    const segments = [
      { ratePerSec: 10, seconds: 1 },
      { ratePerSec: 0, seconds: 1 },
      { ratePerSec: 2000, seconds: 0.5 },
    ];
    const times = poissonArrivals(segments, 3);
    expect(times.filter((t) => t >= 1000 && t < 2000)).toEqual([]);
    const peak = times.filter((t) => t >= 2000).length;
    // Poisson count: mean 1,000, SD about 32.
    expect(peak).toBeGreaterThan(850);
    expect(peak).toBeLessThan(1150);
    expect(times[times.length - 1]!).toBeLessThan(profileMs(segments));
    expect(profileMs(segments)).toBe(2500);
  });

  it("returns no arrivals for a zero rate or zero length", () => {
    expect(poissonArrivals([], 1)).toEqual([]);
    expect(poissonArrivals([{ ratePerSec: 0, seconds: 10 }], 1)).toEqual([]);
    expect(poissonArrivals([{ ratePerSec: 100, seconds: 0 }], 1)).toEqual([]);
  });

  it("rejects bad rates, bad lengths and runaway schedules", () => {
    expect(() => poissonArrivals([{ ratePerSec: -1, seconds: 1 }], 1)).toThrow(RangeError);
    expect(() => poissonArrivals([{ ratePerSec: Number.NaN, seconds: 1 }], 1)).toThrow(RangeError);
    expect(() => poissonArrivals([{ ratePerSec: 1, seconds: Number.POSITIVE_INFINITY }], 1)).toThrow(RangeError);
    expect(() => poissonArrivals([{ ratePerSec: MAX_ARRIVALS + 1, seconds: 1 }], 1)).toThrow(/limit/);
  });
});

describe("PRODUCTION_CALLS_PER_SEC", () => {
  it("is 100,000 calls a day", () => {
    expect(PRODUCTION_CALLS_PER_SEC * 86_400).toBeCloseTo(100_000, 6);
    expect(PRODUCTION_CALLS_PER_SEC).toBeCloseTo(1.157, 3);
  });
});
