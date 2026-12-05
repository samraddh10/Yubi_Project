import { mulberry32 } from "../generator/rng.ts";

/**
 * Arrival schedules for the open-loop load test. Calls in production do not arrive evenly: independent customers
 * hang up at independent times, which is a Poisson process. The gaps between arrivals are then exponential.
 */

/** 100,000 calls a day, the volume in the brief: about 1.16 calls a second. */
export const PRODUCTION_CALLS_PER_SEC = 100_000 / 86_400;

/** One stretch of a load profile: calls arrive at random, `ratePerSec` a second on average, for `seconds`. */
export interface RateSegment {
  ratePerSec: number;
  seconds: number;
}

/** A schedule larger than this is a mistake, not a load test. */
export const MAX_ARRIVALS = 5_000_000;

/**
 * Arrival times in ms from the start, ascending, of a Poisson process whose rate is constant within each segment.
 * Each gap is drawn by inverse transform, −ln(1 − U) / rate, from a seeded mulberry32, so a seed always gives the
 * same schedule. The process is memoryless, so starting a fresh gap at each segment boundary is exact.
 */
export function poissonArrivals(segments: readonly RateSegment[], seed: number): number[] {
  let expected = 0;
  for (const { ratePerSec, seconds } of segments) {
    if (!(Number.isFinite(ratePerSec) && ratePerSec >= 0)) throw new RangeError(`rate must be a finite number ≥ 0, got ${ratePerSec}`);
    if (!(Number.isFinite(seconds) && seconds >= 0)) throw new RangeError(`seconds must be a finite number ≥ 0, got ${seconds}`);
    expected += ratePerSec * seconds;
  }
  if (expected > MAX_ARRIVALS) throw new RangeError(`about ${Math.round(expected)} arrivals expected; the limit is ${MAX_ARRIVALS}`);

  const rand = mulberry32(seed);
  const out: number[] = [];
  let start = 0;
  for (const { ratePerSec, seconds } of segments) {
    const end = start + seconds * 1000;
    if (ratePerSec > 0) {
      const meanGapMs = 1000 / ratePerSec;
      // rand() is in [0, 1), so 1 − rand() is in (0, 1] and the log is finite.
      for (let t = start - Math.log(1 - rand()) * meanGapMs; t < end; t -= Math.log(1 - rand()) * meanGapMs) out.push(t);
    }
    start = end;
  }
  return out;
}

/** The total length of a profile, in ms. */
export function profileMs(segments: readonly RateSegment[]): number {
  return segments.reduce((sum, s) => sum + s.seconds * 1000, 0);
}
