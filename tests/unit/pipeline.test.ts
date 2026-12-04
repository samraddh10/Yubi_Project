import fc from "fast-check";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { runPipeline } from "../../src/pipeline/auditor.ts";
import { IdempotencyStore, contentHash } from "../../src/pipeline/idempotency.ts";
import { InMemoryQueue } from "../../src/pipeline/inMemoryQueue.ts";
import { MAX_LINE_CHARS, fileSource, parseLine } from "../../src/pipeline/ingest.ts";
import { Ledger } from "../../src/pipeline/ledger.ts";
import { CallSchema, SpeechTurnSchema, SystemTurnSchema } from "../../src/types.ts";
import { adversarialCalls, fixtureLines, source } from "../support/data.ts";

const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

describe("InMemoryQueue", () => {
  it("rejects a capacity below 1", () => {
    expect(() => new InMemoryQueue(0)).toThrow(RangeError);
    expect(() => new InMemoryQueue(1.5)).toThrow(RangeError);
  });

  it("is FIFO and makes push() wait while full", async () => {
    const q = new InMemoryQueue<number>(2);
    await q.push(1);
    await q.push(2);
    let third = false;
    const pending = q.push(3).then(() => (third = true));
    await tick();
    expect(third).toBe(false);
    expect(q.size).toBe(2);
    expect(await q.pop()).toBe(1);
    await pending;
    expect(third).toBe(true);
    expect(await q.pop()).toBe(2);
    expect(await q.pop()).toBe(3);
    expect(q.highWater).toBe(2);
  });

  it("hands an item to a reader that arrived while the pusher was waiting for room", async () => {
    const q = new InMemoryQueue<number>(1);
    await q.push(1);
    const pushed = q.push(2);
    const first = q.pop();
    const second = q.pop();
    await pushed;
    expect(await first).toBe(1);
    expect(await second).toBe(2);
  });

  it("drains after close(), then gives undefined; push() after close() rejects", async () => {
    const q = new InMemoryQueue<string>(4);
    await q.push("a");
    q.close();
    expect(await q.pop()).toBe("a");
    expect(await q.pop()).toBeUndefined();
    await expect(q.push("b")).rejects.toThrow(/after close/);
    const idle = new InMemoryQueue<string>(1);
    const reader = idle.pop();
    idle.close();
    expect(await reader).toBeUndefined();
  });

  it("delivers every item exactly once, in order per reader, under random timing (property)", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 1, max: 5 }),
        fc.integer({ min: 1, max: 6 }),
        fc.array(fc.nat(3), { minLength: 1, maxLength: 60 }),
        async (capacity, readers, delays) => {
          const q = new InMemoryQueue<number>(capacity);
          const seen: number[][] = Array.from({ length: readers }, () => []);
          const consume = async (r: number) => {
            for (;;) {
              const item = await q.pop();
              if (item === undefined) return;
              seen[r]!.push(item);
              for (let k = 0; k < delays[item % delays.length]!; k++) await tick();
            }
          };
          const running = Array.from({ length: readers }, (_, r) => consume(r));
          for (let i = 0; i < delays.length; i++) await q.push(i);
          q.close();
          await Promise.all(running);
          expect(seen.flat().sort((a, b) => a - b)).toEqual(delays.map((_, i) => i));
          for (const items of seen) expect(items).toEqual([...items].sort((a, b) => a - b));
          expect(q.highWater).toBeLessThanOrEqual(capacity);
        },
      ),
      { numRuns: 60 },
    );
  });
});

describe("parseLine", () => {
  const valid = fixtureLines("adversarial.jsonl")[0]!;

  it("accepts a valid call", () => {
    const r = parseLine(valid);
    expect(r.ok && r.call.callId).toBe("adv_001");
  });

  it("names the reason, and the callId when it can", () => {
    expect(parseLine("{oops")).toMatchObject({ ok: false, reason: "invalid_json", callId: null });
    const badTz = parseLine(valid.replace('"Asia/Kolkata"', '"Nowhere/Land"'));
    expect(badTz).toMatchObject({ ok: false, reason: "schema", callId: "adv_001" });
    expect(!badTz.ok && badTz.detail).toMatch(/customerTimezone: unknown IANA time zone/);
    expect(parseLine("[1,2]")).toMatchObject({ ok: false, reason: "schema", callId: null });
  });

  it("refuses lines over the size limit without parsing them", () => {
    expect(parseLine("x".repeat(MAX_LINE_CHARS + 1))).toMatchObject({ ok: false, reason: "line_too_long" });
  });
});

describe("idempotency", () => {
  const call = adversarialCalls()[0]!;

  it("hashes content, not key order", () => {
    const reversed = Object.fromEntries(Object.entries(call).reverse()) as typeof call;
    reversed.turns = call.turns.map((t) => Object.fromEntries(Object.entries(t).reverse()) as typeof t);
    expect(contentHash(reversed)).toBe(contentHash(call));
    expect(contentHash(CallSchema.parse({ ...call, deliveryAttempt: 3 }))).toBe(contentHash(call));
  });

  it("covers every field of the schema: changing any one of them changes the hash", () => {
    const base = contentHash(call);
    const changeValue = (v: unknown): unknown => (typeof v === "number" ? v + 1 : typeof v === "string" ? `${v}x` : v);
    for (const key of Object.keys(call) as Array<keyof typeof call>) {
      if (key === "turns") continue;
      expect(contentHash({ ...call, [key]: changeValue(call[key]) }), key).not.toBe(base);
    }
    const speech = call.turns.findIndex((t) => t.speaker !== "system" && t.asrConfidence !== undefined);
    const system = call.turns.findIndex((t) => t.speaker === "system");
    // The call used here has every field the schema defines, so a field added later must be added to the hash too.
    expect(Object.keys(call).sort()).toEqual(Object.keys(CallSchema.shape).sort());
    expect(Object.keys(call.turns[speech]!).sort()).toEqual(Object.keys(SpeechTurnSchema.shape).sort());
    expect(Object.keys(call.turns[system]!).sort()).toEqual(Object.keys(SystemTurnSchema.shape).sort());
    for (const idx of [speech, system]) {
      const turn = call.turns[idx]!;
      for (const key of Object.keys(turn)) {
        const turns = call.turns.map((t, k) => (k === idx ? { ...t, [key]: changeValue((t as Record<string, unknown>)[key]) } : t));
        if (key === "speaker") continue; // changing the speaker changes the shape; covered by the text and event fields
        expect(contentHash({ ...call, turns } as typeof call), `turn.${key}`).not.toBe(base);
      }
    }
  });

  it("tells new, duplicate and conflicting deliveries apart", () => {
    const store = new IdempotencyStore();
    expect(store.check("c1", "h1", 0)).toEqual({ kind: "new" });
    expect(store.check("c1", "h1", 5)).toEqual({ kind: "duplicate", firstSeq: 0 });
    expect(store.check("c1", "h2", 6)).toEqual({ kind: "conflict", firstSeq: 0 });
    expect(store.check("c2", "h2", 7)).toEqual({ kind: "new" });
    expect(store.size).toBe(2);
  });
});

describe("Ledger", () => {
  it("balances when every record has one outcome", () => {
    const ledger = new Ledger();
    const seqs = [ledger.ingest(), ledger.ingest(), ledger.ingest()];
    ledger.record(seqs[0]!, "verdict");
    ledger.record(seqs[1]!, "dlq");
    ledger.record(seqs[2]!, "duplicate");
    expect(ledger.check({ verdicts: 1, dlq: 1, duplicates: 1 })).toMatchObject({ ok: true, ingested: 3, verdicts: 1, dlq: 1, duplicates: 1 });
  });

  it("catches missing, double, unknown and unemitted outcomes", () => {
    const ledger = new Ledger();
    ledger.ingest();
    ledger.ingest();
    ledger.record(0, "verdict");
    expect(ledger.check()).toMatchObject({ ok: false, missing: [1], missingCount: 1 });
    ledger.record(1, "dlq");
    ledger.record(1, "verdict");
    ledger.record(9, "dlq");
    const c = ledger.check({ verdicts: 0, dlq: 1, duplicates: 0 });
    expect(c).toMatchObject({ ok: false, doubleCounted: [1], unknown: [9] });
    expect(c.outputMismatch).toEqual(["emitted 0 verdicts, ledger has 1"]);
  });
});

describe("runPipeline", () => {
  it("rejects a bad concurrency", async () => {
    await expect(runPipeline([], { concurrency: 0 })).rejects.toThrow(RangeError);
  });

  it("reads files with a BOM and CRLF line ends, and skips blank lines", async () => {
    const dir = mkdtempSync(join(tmpdir(), "vaa-ingest-"));
    try {
      const lines = fixtureLines("adversarial.jsonl").slice(0, 3);
      const path = join(dir, "calls.jsonl");
      writeFileSync(path, "﻿" + lines.join("\r\n") + "\r\n\r\n   \r\n");
      const r = await runPipeline([fileSource(path)]);
      expect(r.verdicts.map((v) => v.callId)).toEqual(["adv_001", "adv_002", "adv_003"]);
      expect(r.dlq).toEqual([]);
      expect(r.blankLines).toBe(2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reads lines that span read chunks, CRLF ends, and a last line with no newline", async () => {
    const dir = mkdtempSync(join(tmpdir(), "vaa-ingest-"));
    try {
      const lines = fixtureLines("adversarial.jsonl");
      // About 59 KB per copy of the fixtures, so the two copies put lines across the 64 KB read chunks.
      const body = [...lines, ...lines.map((l) => l.replace(/"callId":"adv_/, '"callId":"copy_'))].join("\r\n");
      const path = join(dir, "calls.jsonl");
      writeFileSync(path, body);
      const r = await runPipeline([fileSource(path)]);
      expect(r.dlq).toEqual([]);
      expect(r.verdicts).toHaveLength(lines.length * 2);
      expect(r.verdicts.at(-1)!.callId).toBe(`copy_${String(lines.length).padStart(3, "0")}`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("drops oversized lines without buffering them, and keeps going", async () => {
    const dir = mkdtempSync(join(tmpdir(), "vaa-ingest-"));
    try {
      const [a, b] = fixtureLines("adversarial.jsonl");
      const path = join(dir, "calls.jsonl");
      writeFileSync(path, `${a}\n${"x".repeat(200_000)}\n${b}\n${"y".repeat(5000)}`);
      const r = await runPipeline([fileSource(path, 4000)]);
      expect(r.verdicts.map((v) => v.callId)).toEqual(["adv_001", "adv_002"]);
      expect(r.dlq.map((d) => [d.line, d.reason, d.detail])).toEqual([
        [2, "line_too_long", "200000 characters (limit 4000)"],
        [4, "line_too_long", "5000 characters (limit 4000)"],
      ]);
      expect(r.conservation.ok).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("names the source and line of every DLQ entry and duplicate", async () => {
    const r = await runPipeline([source("malformed.jsonl", fixtureLines("malformed.jsonl"))]);
    expect(r.duplicates.map((d) => [d.line, d.firstSeq])).toEqual([
      [2, 0],
      [3, 0],
    ]);
    expect(r.dlq.find((d) => d.reason === "conflict")).toMatchObject({ source: "malformed.jsonl", line: 4, callId: "mal_base_001" });
    expect(r.dlq.every((d) => d.source === "malformed.jsonl" && d.line > 0 && d.detail !== "")).toBe(true);
  });
});
