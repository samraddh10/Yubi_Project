/**
 * Proportions with 95% Wilson score intervals. Unlike the normal approximation, the Wilson interval stays
 * inside [0, 1] and is still sensible at 0/n and n/n, which is where a good detector's precision and
 * recall sit on small per-policy samples.
 */

/** z for a two-sided 95% interval. */
export const Z95 = 1.959963984540054;

export interface Interval {
  lo: number;
  hi: number;
}

export interface Rate {
  /** Successes. */
  k: number;
  /** Trials. */
  n: number;
  /** k / n; NaN when n is 0. */
  value: number;
  ci: Interval;
}

/** The Wilson score interval for k successes in n trials; NaN bounds when n is 0. */
export function wilson(k: number, n: number, z = Z95): Interval {
  if (!Number.isInteger(k) || !Number.isInteger(n) || k < 0 || n < 0 || k > n) throw new RangeError(`need integers 0 ≤ k ≤ n, got k=${k}, n=${n}`);
  if (n === 0) return { lo: Number.NaN, hi: Number.NaN };
  const p = k / n;
  const z2 = z * z;
  const denom = 1 + z2 / n;
  const center = (p + z2 / (2 * n)) / denom;
  const half = (z * Math.sqrt((p * (1 - p)) / n + z2 / (4 * n * n))) / denom;
  // Clamp float error at the ends: 0/n must give lo = 0 exactly, n/n hi = 1.
  return { lo: k === 0 ? 0 : Math.max(0, center - half), hi: k === n ? 1 : Math.min(1, center + half) };
}

export function rate(k: number, n: number): Rate {
  return { k, n, value: n > 0 ? k / n : Number.NaN, ci: wilson(k, n) };
}

/** The harmonic mean of precision and recall; NaN when either is undefined, 0 when both are 0. */
export function f1(precision: number, recall: number): number {
  if (Number.isNaN(precision) || Number.isNaN(recall)) return Number.NaN;
  return precision + recall === 0 ? 0 : (2 * precision * recall) / (precision + recall);
}
