import { createHash } from "node:crypto";
import type { Call } from "../types.ts";

/**
 * Idempotency (invariant I2). Delivery is at least once, so the same call can arrive more than once.
 * A call is identified by its callId plus a hash of its validated content:
 * - same callId, same content → a redelivery, audited once;
 * - same callId, different content → a conflict, sent to the DLQ instead of silently picking one.
 * The hash covers the call after validation, field by field in a fixed order, so key order, whitespace
 * and unknown fields (e.g. a delivery attempt counter) do not make a redelivery look like a new call.
 */

/**
 * Every audited field of a call, in a fixed order. Written out by hand rather than by sorting keys at run time:
 * it is several times faster, and a unit test fails if a schema field is ever left out.
 */
export function canonicalCall(call: Call): string {
  return JSON.stringify([
    call.callId,
    call.startedAt,
    call.customerTimezone,
    call.campaign,
    call.endedBy,
    call.turns.map((t) =>
      t.speaker === "system"
        ? [t.i, t.speaker, t.event, t.name, t.result]
        : [t.i, t.speaker, t.text, t.tStartMs, t.tEndMs, t.asrConfidence ?? null],
    ),
  ]);
}

export function contentHash(call: Call): string {
  return createHash("sha256").update(canonicalCall(call)).digest("hex");
}

export type Delivery = { kind: "new" } | { kind: "duplicate"; firstSeq: number } | { kind: "conflict"; firstSeq: number };

/** Remembers the first valid delivery of each callId. In a multi-process setup this becomes a shared store (e.g. Redis SET NX). */
export class IdempotencyStore {
  private readonly seen = new Map<string, { hash: string; seq: number }>();

  check(callId: string, hash: string, seq: number): Delivery {
    const first = this.seen.get(callId);
    if (!first) {
      this.seen.set(callId, { hash, seq });
      return { kind: "new" };
    }
    return first.hash === hash ? { kind: "duplicate", firstSeq: first.seq } : { kind: "conflict", firstSeq: first.seq };
  }

  get size(): number {
    return this.seen.size;
  }
}
