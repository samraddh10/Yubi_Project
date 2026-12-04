/**
 * The ledger behind invariant I1 (conservation): every ingested record ends in exactly one outcome.
 * - verdict: audited;
 * - dlq: rejected with a reason (malformed, conflicting, or the audit itself failed);
 * - duplicate: a redelivery of a call that already has its verdict.
 * So ingested = verdicts + DLQ + duplicates, with no record missing and none counted twice.
 * Recording never throws: a bookkeeping bug shows up in check(), and the run exits non-zero.
 */

export type Outcome = "verdict" | "dlq" | "duplicate";

export interface ConservationReport {
  ok: boolean;
  ingested: number;
  verdicts: number;
  dlq: number;
  duplicates: number;
  /** Records with no outcome (first 20). */
  missing: number[];
  missingCount: number;
  /** Records given a second outcome. */
  doubleCounted: number[];
  /** Outcomes recorded for a record that was never ingested. */
  unknown: number[];
  /** Mismatches between the ledger and what the run actually emitted. */
  outputMismatch: string[];
}

const SHOWN = 20;

export class Ledger {
  private readonly outcomes: Array<Outcome | undefined> = [];
  private readonly counts: Record<Outcome, number> = { verdict: 0, dlq: 0, duplicate: 0 };
  private readonly doubles: number[] = [];
  private readonly strays: number[] = [];

  /** Registers a new record and returns its sequence number. */
  ingest(): number {
    this.outcomes.push(undefined);
    return this.outcomes.length - 1;
  }

  get ingested(): number {
    return this.outcomes.length;
  }

  record(seq: number, outcome: Outcome): void {
    if (!Number.isInteger(seq) || seq < 0 || seq >= this.outcomes.length) {
      this.strays.push(seq);
      return;
    }
    if (this.outcomes[seq] !== undefined) {
      this.doubles.push(seq);
      return;
    }
    this.outcomes[seq] = outcome;
    this.counts[outcome]++;
  }

  /** Checks conservation, and, when given, that the emitted outputs match the ledger's counts. */
  check(emitted?: { verdicts: number; dlq: number; duplicates: number }): ConservationReport {
    const missing: number[] = [];
    let missingCount = 0;
    this.outcomes.forEach((o, seq) => {
      if (o !== undefined) return;
      missingCount++;
      if (missing.length < SHOWN) missing.push(seq);
    });
    const outputMismatch: string[] = [];
    if (emitted) {
      if (emitted.verdicts !== this.counts.verdict) outputMismatch.push(`emitted ${emitted.verdicts} verdicts, ledger has ${this.counts.verdict}`);
      if (emitted.dlq !== this.counts.dlq) outputMismatch.push(`emitted ${emitted.dlq} DLQ entries, ledger has ${this.counts.dlq}`);
      if (emitted.duplicates !== this.counts.duplicate) outputMismatch.push(`emitted ${emitted.duplicates} duplicates, ledger has ${this.counts.duplicate}`);
    }
    const sum = this.counts.verdict + this.counts.dlq + this.counts.duplicate;
    return {
      ok: missingCount === 0 && this.doubles.length === 0 && this.strays.length === 0 && outputMismatch.length === 0 && sum === this.ingested,
      ingested: this.ingested,
      verdicts: this.counts.verdict,
      dlq: this.counts.dlq,
      duplicates: this.counts.duplicate,
      missing,
      missingCount,
      doubleCounted: this.doubles.slice(0, SHOWN),
      unknown: this.strays.slice(0, SHOWN),
      outputMismatch,
    };
  }
}
