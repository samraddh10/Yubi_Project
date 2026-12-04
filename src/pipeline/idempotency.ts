import { createHash } from "node:crypto";
import type { Call } from "../types.ts";

/**
 * Idempotency (invariant I2). Delivery is at least once, so the same call can arrive more than once.
 * A call is identified by its callId plus a hash of its validated content:
 * - same callId, same content → a redelivery, audited once;
 * - same callId, different content → a conflict, sent to the DLQ instead of silently picking one.
 * The hash covers the call after validation, so key order, whitespace and unknown fields
 * (e.g. a delivery attempt counter) do not make a redelivery look like a new call.
 */

/** JSON with object keys sorted at every level, so equal values always serialize to the same string. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record)
      .filter((k) => record[k] !== undefined)
      .sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(record[k])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

export function contentHash(call: Call): string {
  return createHash("sha256").update(canonicalJson(call)).digest("hex");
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
