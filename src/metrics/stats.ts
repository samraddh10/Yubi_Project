import { mulberry32 } from "../generator/rng.ts";
import { percentile } from "./latency.ts";

/**
 * Statistics for repeated benchmark trials. One run's throughput depends on the state of the machine at the time
 * (CPU frequency, other processes, when the garbage collector runs), so the bench repeats a run and reports the
 * centre with an interval instead of a single number.
 */

export interface Interval {
  lo: number;
  hi: number;
}

export interface TrialStats {
  /** In trial order. */
  values: number[];
  n: number;
  median: number;
  mean: number;
  /** Sample standard deviation (n − 1). NaN below 2 values. */
  sd: number;
  /** sd / mean. */
  cv: number;
  min: number;
  max: number;
  /** 95% interval for the mean: Student t with n − 1 degrees of freedom. NaN bounds below 2 values. */
  meanCi95: Interval;
  /** 95% percentile-bootstrap interval for the median (seeded, so the same values give the same interval). */
  medianCi95: Interval;
}

const NO_INTERVAL: Interval = { lo: Number.NaN, hi: Number.NaN };

export function mean(values: readonly number[]): number {
  if (values.length === 0) return Number.NaN;
  let sum = 0;
  for (const v of values) sum += v;
  return sum / values.length;
}

/** The middle value, or the mean of the two middle values for an even count. NaN when empty. */
export function median(values: readonly number[]): number {
  if (values.length === 0) return Number.NaN;
  const sorted = Float64Array.from(values).sort();
  const mid = sorted.length >> 1;
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

/** Sample standard deviation, with n − 1 in the denominator. NaN below 2 values. */
export function sampleSd(values: readonly number[]): number {
  if (values.length < 2) return Number.NaN;
  const m = mean(values);
  let ss = 0;
  for (const v of values) ss += (v - m) * (v - m);
  return Math.sqrt(ss / (values.length - 1));
}

/** t(0.975, df) for df = 1..30, the two-sided 95% critical values of Student's t distribution. */
const T975 = [
  12.706205, 4.302653, 3.182446, 2.776445, 2.570582, 2.446912, 2.364624, 2.306004, 2.262157, 2.228139, 2.200985, 2.178813, 2.160369, 2.144787,
  2.131450, 2.119905, 2.109816, 2.100922, 2.093024, 2.085963, 2.079614, 2.073873, 2.068658, 2.063899, 2.059539, 2.055529, 2.051831, 2.048407,
  2.045230, 2.042272,
];
const Z975 = 1.959963984540054;

/**
 * The two-sided 95% critical value of Student's t with `df` degrees of freedom. Exact table values up to 30;
 * above that, the Cornish–Fisher expansion around the normal quantile (error below 1e-6 there).
 */
export function tCritical95(df: number): number {
  if (!Number.isInteger(df) || df < 1) throw new RangeError(`degrees of freedom must be a positive integer, got ${df}`);
  if (df <= T975.length) return T975[df - 1]!;
  const z = Z975;
  const z2 = z * z;
  const g1 = (z * (z2 + 1)) / 4;
  const g2 = (z * ((5 * z2 + 16) * z2 + 3)) / 96;
  const g3 = (z * (((3 * z2 + 19) * z2 + 17) * z2 - 15)) / 384;
  const g4 = (z * ((((79 * z2 + 776) * z2 + 1482) * z2 - 1920) * z2 - 945)) / 92160;
  return z + g1 / df + g2 / df ** 2 + g3 / df ** 3 + g4 / df ** 4;
}

/** 95% interval for the mean: mean ± t(0.975, n − 1) · sd / √n. NaN bounds below 2 values. */
export function tInterval95(values: readonly number[]): Interval {
  if (values.length < 2) return NO_INTERVAL;
  const m = mean(values);
  const half = (tCritical95(values.length - 1) * sampleSd(values)) / Math.sqrt(values.length);
  return { lo: m - half, hi: m + half };
}

export interface BootstrapOptions {
  /** Default 10,000. */
  resamples?: number;
  /** Default 1. */
  seed?: number;
  /** The statistic; default the median. */
  statistic?: (sample: readonly number[]) => number;
}

/**
 * 95% percentile-bootstrap interval: resample the values with replacement, compute the statistic on each resample,
 * and take the 2.5th and 97.5th percentiles (nearest rank). Seeded, so it is reproducible. NaN bounds below 2 values.
 * With very few values the interval is coarse: for 5 values the median's interval is usually [min, max].
 */
export function bootstrapInterval95(values: readonly number[], opts: BootstrapOptions = {}): Interval {
  if (values.length < 2) return NO_INTERVAL;
  const resamples = opts.resamples ?? 10_000;
  if (!Number.isInteger(resamples) || resamples < 1) throw new RangeError(`resamples must be a positive integer, got ${resamples}`);
  const statistic = opts.statistic ?? median;
  const rand = mulberry32(opts.seed ?? 1);
  const n = values.length;
  const sample = new Array<number>(n);
  const stats = new Float64Array(resamples);
  for (let r = 0; r < resamples; r++) {
    for (let i = 0; i < n; i++) sample[i] = values[Math.floor(rand() * n)]!;
    stats[r] = statistic(sample);
  }
  stats.sort();
  return { lo: percentile(stats, 2.5), hi: percentile(stats, 97.5) };
}

/**
 * 95% percentile-bootstrap interval for the ratio of two medians, median(num) / median(den): each resample
 * draws from both groups independently. Used for speed-up (calls/s with N threads over calls/s with one).
 * Seeded; NaN bounds when either group has fewer than 2 values.
 */
export function bootstrapRatioInterval95(num: readonly number[], den: readonly number[], opts: { resamples?: number; seed?: number } = {}): Interval {
  if (num.length < 2 || den.length < 2) return NO_INTERVAL;
  const resamples = opts.resamples ?? 10_000;
  if (!Number.isInteger(resamples) || resamples < 1) throw new RangeError(`resamples must be a positive integer, got ${resamples}`);
  const rand = mulberry32(opts.seed ?? 1);
  const draw = (values: readonly number[], into: number[]) => {
    for (let i = 0; i < values.length; i++) into[i] = values[Math.floor(rand() * values.length)]!;
    return median(into);
  };
  const a = new Array<number>(num.length);
  const b = new Array<number>(den.length);
  const ratios = new Float64Array(resamples);
  for (let r = 0; r < resamples; r++) ratios[r] = draw(num, a) / draw(den, b);
  ratios.sort();
  return { lo: percentile(ratios, 2.5), hi: percentile(ratios, 97.5) };
}

/** Everything the bench reports about one measure across repeated trials. */
export function describeTrials(values: readonly number[], seed = 1): TrialStats {
  const m = mean(values);
  const sd = sampleSd(values);
  return {
    values: [...values],
    n: values.length,
    median: median(values),
    mean: m,
    sd,
    cv: sd / m,
    min: values.length ? Math.min(...values) : Number.NaN,
    max: values.length ? Math.max(...values) : Number.NaN,
    meanCi95: tInterval95(values),
    medianCi95: bootstrapInterval95(values, { seed }),
  };
}
