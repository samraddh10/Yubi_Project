import { describe, expect, it } from "vitest";
import { mulberry32 } from "../../src/generator/rng.ts";
import { bootstrapInterval95, bootstrapRatioInterval95, describeTrials, mean, median, sampleSd, tCritical95, tInterval95 } from "../../src/metrics/stats.ts";

/** Standard normal draws (Box–Muller) from a seeded generator. */
function normals(seed: number): () => number {
  const rand = mulberry32(seed);
  return () => Math.sqrt(-2 * Math.log(1 - rand())) * Math.cos(2 * Math.PI * rand());
}

describe("mean, median, sample SD", () => {
  it("handles odd and even counts and leaves the input alone", () => {
    const values = [5, 1, 4, 2, 3];
    expect(median(values)).toBe(3);
    expect(values).toEqual([5, 1, 4, 2, 3]);
    expect(median([4, 1, 3, 2])).toBe(2.5);
    expect(median([7])).toBe(7);
    expect(mean([1, 2, 3, 4])).toBe(2.5);
  });

  it("uses n − 1 for the SD", () => {
    // Population SD 2; the sample SD is sqrt(32 / 7).
    expect(sampleSd([2, 4, 4, 4, 5, 5, 7, 9])).toBeCloseTo(Math.sqrt(32 / 7), 12);
    expect(sampleSd([3, 3, 3])).toBe(0);
  });

  it("returns NaN where the statistic does not exist", () => {
    expect(mean([])).toBeNaN();
    expect(median([])).toBeNaN();
    expect(sampleSd([1])).toBeNaN();
  });
});

describe("tCritical95", () => {
  it("matches the published t table", () => {
    expect(tCritical95(1)).toBeCloseTo(12.706205, 5);
    expect(tCritical95(2)).toBeCloseTo(4.302653, 5);
    expect(tCritical95(4)).toBeCloseTo(2.776445, 5);
    expect(tCritical95(9)).toBeCloseTo(2.262157, 5);
    expect(tCritical95(30)).toBeCloseTo(2.042272, 5);
  });

  it("uses an expansion past the table that agrees with the exact quantiles", () => {
    // Quantiles computed by integrating the t density numerically.
    expect(tCritical95(31)).toBeCloseTo(2.039513, 5);
    expect(tCritical95(40)).toBeCloseTo(2.021075, 5);
    expect(tCritical95(60)).toBeCloseTo(2.000298, 5);
    expect(tCritical95(120)).toBeCloseTo(1.97993, 5);
    expect(tCritical95(1_000_000)).toBeCloseTo(1.959964, 5);
  });

  it("falls as the degrees of freedom grow, towards the normal 1.96", () => {
    for (let df = 1; df < 200; df++) expect(tCritical95(df + 1)).toBeLessThan(tCritical95(df));
    expect(tCritical95(200)).toBeGreaterThan(1.959963);
  });

  it("rejects degrees of freedom that are not positive integers", () => {
    expect(() => tCritical95(0)).toThrow(RangeError);
    expect(() => tCritical95(2.5)).toThrow(RangeError);
  });
});

describe("tInterval95", () => {
  it("is mean ± t · sd / √n", () => {
    // mean 12, sd 2, n 3: half-width 4.302653 · 2 / √3.
    const ci = tInterval95([10, 12, 14]);
    const half = (4.302653 * 2) / Math.sqrt(3);
    expect(ci.lo).toBeCloseTo(12 - half, 5);
    expect(ci.hi).toBeCloseTo(12 + half, 5);
  });

  it("covers the true mean about 95% of the time with 5 trials (it would be about 88% with 1.96)", () => {
    const draw = normals(7);
    let covered = 0;
    const experiments = 4000;
    for (let e = 0; e < experiments; e++) {
      const sample = Array.from({ length: 5 }, () => 100 + 10 * draw());
      const ci = tInterval95(sample);
      if (ci.lo <= 100 && 100 <= ci.hi) covered++;
    }
    expect(covered / experiments).toBeGreaterThan(0.93);
    expect(covered / experiments).toBeLessThan(0.97);
  });

  it("has no interval below two values", () => {
    expect(tInterval95([5])).toEqual({ lo: NaN, hi: NaN });
  });
});

describe("bootstrapInterval95", () => {
  it("is reproducible: the same values and seed give the same interval", () => {
    const values = [3410, 3482, 3530, 3468, 3501];
    expect(bootstrapInterval95(values, { seed: 9 })).toEqual(bootstrapInterval95(values, { seed: 9 }));
  });

  it("stays within the observed values, and collapses on constant values", () => {
    const values = [3410, 3482, 3530, 3468, 3501];
    for (const seed of [1, 2, 3]) {
      const ci = bootstrapInterval95(values, { seed });
      expect(ci.lo).toBeGreaterThanOrEqual(3410);
      expect(ci.hi).toBeLessThanOrEqual(3530);
      expect(ci.lo).toBeLessThanOrEqual(median(values));
      expect(ci.hi).toBeGreaterThanOrEqual(median(values));
    }
    expect(bootstrapInterval95([4, 4, 4, 4])).toEqual({ lo: 4, hi: 4 });
  });

  it("agrees with the t interval for the mean of a large sample", () => {
    const rand = mulberry32(11);
    const values = Array.from({ length: 400 }, () => rand());
    const boot = bootstrapInterval95(values, { statistic: mean, seed: 5 });
    const t = tInterval95(values);
    expect(Math.abs(boot.lo - t.lo)).toBeLessThan(0.004);
    expect(Math.abs(boot.hi - t.hi)).toBeLessThan(0.004);
  });

  it("has no interval below two values, and rejects a bad resample count", () => {
    expect(bootstrapInterval95([1])).toEqual({ lo: NaN, hi: NaN });
    expect(() => bootstrapInterval95([1, 2], { resamples: 0 })).toThrow(RangeError);
  });
});

describe("bootstrapRatioInterval95", () => {
  it("brackets the ratio of medians within the extreme ratios, reproducibly", () => {
    const fast = [7000, 7100, 6900, 7050, 6950];
    const slow = [3500, 3480, 3520, 3490, 3510];
    const ci = bootstrapRatioInterval95(fast, slow, { seed: 4 });
    expect(ci).toEqual(bootstrapRatioInterval95(fast, slow, { seed: 4 }));
    expect(ci.lo).toBeLessThanOrEqual(median(fast) / median(slow));
    expect(ci.hi).toBeGreaterThanOrEqual(median(fast) / median(slow));
    expect(ci.lo).toBeGreaterThanOrEqual(6900 / 3520);
    expect(ci.hi).toBeLessThanOrEqual(7100 / 3480);
  });

  it("is exactly the ratio for constant groups, NaN below two values, and rejects a bad resample count", () => {
    expect(bootstrapRatioInterval95([6, 6, 6], [3, 3])).toEqual({ lo: 2, hi: 2 });
    expect(bootstrapRatioInterval95([1], [1, 2])).toEqual({ lo: NaN, hi: NaN });
    expect(() => bootstrapRatioInterval95([1, 2], [1, 2], { resamples: 0 })).toThrow(RangeError);
  });
});

describe("describeTrials", () => {
  it("summarizes trials in order, with both intervals", () => {
    const values = [3482, 3410, 3530, 3468, 3501];
    const s = describeTrials(values, 3);
    expect(s.values).toEqual(values);
    expect(s.n).toBe(5);
    expect(s.median).toBe(3482);
    expect(s.min).toBe(3410);
    expect(s.max).toBe(3530);
    expect(s.mean).toBeCloseTo(3478.2, 10);
    expect(s.cv).toBeCloseTo(s.sd / s.mean, 12);
    expect(s.meanCi95).toEqual(tInterval95(values));
    expect(s.medianCi95).toEqual(bootstrapInterval95(values, { seed: 3 }));
    expect(describeTrials(values, 3)).toEqual(s);
  });

  it("copes with one trial and with none", () => {
    expect(describeTrials([7]).median).toBe(7);
    expect(describeTrials([7]).meanCi95.lo).toBeNaN();
    expect(describeTrials([]).n).toBe(0);
    expect(describeTrials([]).min).toBeNaN();
  });
});
