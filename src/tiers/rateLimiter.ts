/**
 * Client-side rate limiter for the tier-2 LLM (invariant I9). Free API plans have hard per-minute and per-day
 * quotas; going over them gets 429s, and a storm of 429s gets nothing judged. So every request asks here first.
 *
 * - Requests per minute and tokens per minute are enforced over a sliding 60-second window: for any 60 s
 *   interval, the admitted requests never exceed `rpm` and their tokens never exceed `tpm`. (A token bucket would
 *   allow up to twice the limit across a window boundary; the sliding window does not.)
 * - The daily budget caps admitted requests over a sliding 24 hours.
 * - The server can push back (`retry-after`, or a quota header at zero): pause() holds every request until then.
 * - A circuit breaker opens after `breakerThreshold` consecutive failures and stays open, so a dead endpoint costs
 *   a handful of requests, not one per ambiguous turn.
 * - A request that would wait longer than `maxWaitMs` is refused instead, so a run never stalls on the quota.
 * Every refusal is an error the caller must treat as "not judged", i.e. the turn goes to human review (I5).
 * Requests are admitted one at a time in arrival order. Time comes from an injected clock, so tests run on fake time.
 */

export interface Clock {
  now(): number;
  sleep(ms: number): Promise<void>;
}

export const systemClock: Clock = {
  now: () => Date.now(),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};

export interface RateLimits {
  rpm: number;
  tpm: number;
  /** Requests allowed in any 24 hours. */
  dailyRequests: number;
  /** Refuse rather than wait longer than this for a slot. */
  maxWaitMs: number;
  /** Consecutive failures that open the circuit breaker. */
  breakerThreshold: number;
}

export type LimitRefusal = "budget_exhausted" | "circuit_open" | "wait_too_long" | "too_large";

export class LimitRefused extends Error {
  constructor(
    readonly reason: LimitRefusal,
    detail: string,
  ) {
    super(`${reason}: ${detail}`);
    this.name = "LimitRefused";
  }
}

/** One admitted request. `tokens` starts as the caller's estimate and can be corrected with settle(). */
export interface Permit {
  readonly at: number;
  tokens: number;
}

const MINUTE = 60_000;
const DAY = 86_400_000;

export interface LimiterStats {
  admitted: number;
  refused: Record<LimitRefusal, number>;
  /** Total time requests spent waiting for a slot. */
  waitedMs: number;
}

export class RateLimiter {
  /** Admissions in the last minute, oldest first. */
  private readonly minute: Permit[] = [];
  /** Admission times in the last 24 hours, oldest first. */
  private readonly day: number[] = [];
  private pausedUntil = 0;
  private consecutiveFailures = 0;
  private open = false;
  private tail: Promise<unknown> = Promise.resolve();
  /** Every admitted permit, for tests and reports. Bounded by the daily budget per day of running. */
  readonly history: Permit[] = [];
  readonly stats: LimiterStats = {
    admitted: 0,
    refused: { budget_exhausted: 0, circuit_open: 0, wait_too_long: 0, too_large: 0 },
    waitedMs: 0,
  };

  constructor(
    readonly limits: RateLimits,
    private readonly clock: Clock = systemClock,
  ) {
    for (const key of ["rpm", "tpm", "dailyRequests", "breakerThreshold"] as const) {
      if (!Number.isInteger(limits[key]) || limits[key] < 1) throw new RangeError(`${key} must be a positive integer, got ${limits[key]}`);
    }
    if (!(limits.maxWaitMs >= 0)) throw new RangeError(`maxWaitMs must be >= 0, got ${limits.maxWaitMs}`);
  }

  /** Waits for a slot for a request of about `tokens` tokens. Rejects with LimitRefused when it cannot be admitted. */
  acquire(tokens: number): Promise<Permit> {
    const next = this.tail.then(() => this.admit(tokens));
    this.tail = next.catch(() => undefined);
    return next;
  }

  /** Corrects a permit's token count once the response reports real usage. */
  settle(permit: Permit, tokens: number): void {
    if (Number.isFinite(tokens) && tokens >= 0) permit.tokens = tokens;
  }

  /** The server asked us to wait (retry-after, or a quota at zero): no request is admitted before `until`. */
  pause(until: number): void {
    this.pausedUntil = Math.max(this.pausedUntil, until);
  }

  success(): void {
    this.consecutiveFailures = 0;
  }

  failure(): void {
    if (++this.consecutiveFailures >= this.limits.breakerThreshold) this.open = true;
  }

  /** Opens the breaker at once, e.g. on a rejected API key: no later request can succeed. */
  trip(): void {
    this.open = true;
  }

  get isOpen(): boolean {
    return this.open;
  }

  private refuse(reason: LimitRefusal, detail: string): LimitRefused {
    this.stats.refused[reason]++;
    return new LimitRefused(reason, detail);
  }

  private async admit(tokens: number): Promise<Permit> {
    if (!Number.isFinite(tokens) || tokens < 0) throw new RangeError(`token estimate must be a non-negative number, got ${tokens}`);
    for (;;) {
      const now = this.clock.now();
      this.prune(now);
      if (this.open) throw this.refuse("circuit_open", `${this.limits.breakerThreshold} consecutive failures`);
      if (tokens > this.limits.tpm) throw this.refuse("too_large", `${tokens} tokens is more than the ${this.limits.tpm} per minute limit`);
      if (this.day.length >= this.limits.dailyRequests) throw this.refuse("budget_exhausted", `${this.limits.dailyRequests} requests in the last 24 h`);
      const at = this.earliestSlot(now, tokens);
      if (at <= now) {
        const permit: Permit = { at: now, tokens };
        this.minute.push(permit);
        this.day.push(now);
        this.history.push(permit);
        this.stats.admitted++;
        return permit;
      }
      if (at - now > this.limits.maxWaitMs) throw this.refuse("wait_too_long", `next slot in ${at - now} ms, limit ${this.limits.maxWaitMs} ms`);
      this.stats.waitedMs += at - now;
      await this.clock.sleep(at - now);
    }
  }

  /**
   * The earliest time a request of `tokens` fits: not before a server pause, and once enough of the oldest
   * admissions have left the 60-second window that one more request, and its tokens, stay within the limits.
   */
  private earliestSlot(now: number, tokens: number): number {
    const start = Math.max(now, this.pausedUntil);
    let count = 0;
    let used = 0;
    for (const p of this.minute) {
      if (p.at > start - MINUTE) {
        count++;
        used += p.tokens;
      }
    }
    // Drop the oldest admissions one by one until the new request fits; the slot opens when the last dropped one expires.
    let slot = start;
    for (let k = 0; k < this.minute.length && (count + 1 > this.limits.rpm || used + tokens > this.limits.tpm); k++) {
      const p = this.minute[k]!;
      if (p.at <= start - MINUTE) continue;
      count--;
      used -= p.tokens;
      slot = Math.max(slot, p.at + MINUTE);
    }
    return slot;
  }

  private prune(now: number): void {
    while (this.minute.length && this.minute[0]!.at <= now - MINUTE) this.minute.shift();
    while (this.day.length && this.day[0]! <= now - DAY) this.day.shift();
  }
}
