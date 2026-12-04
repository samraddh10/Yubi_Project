import type { Clock } from "../../src/tiers/rateLimiter.ts";

/** A clock that only moves when something sleeps on it, so rate-limit tests run instantly and exactly. */
export class FakeClock implements Clock {
  constructor(public t = 0) {}

  now(): number {
    return this.t;
  }

  async sleep(ms: number): Promise<void> {
    this.t += Math.max(0, ms);
  }

  advance(ms: number): void {
    this.t += ms;
  }
}
