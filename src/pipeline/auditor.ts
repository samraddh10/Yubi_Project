import type { Call, Verdict } from "../types.ts";
import { IdempotencyStore, contentHash } from "./idempotency.ts";
import { InMemoryQueue } from "./inMemoryQueue.ts";
import type { InputInfo } from "./adapter.ts";
import { BadRecord, OversizedLine, ParsedRecord, parseLine, parseValue, type DlqReason, type ParseResult, type Source } from "./ingest.ts";
import { Ledger, type ConservationReport } from "./ledger.ts";
import type { Queue } from "./queue.ts";
import { OnlineAudit, headerOf, type AuditOptions, type Escalation, type Intervention } from "./stream.ts";

/**
 * The batch pipeline: sources → ingest (validate, dedupe) → bounded queue → worker pool → verdicts.
 * Every record ends in the ledger as a verdict, a DLQ entry or a duplicate (I1).
 * Workers may finish in any order; outputs are sorted by input position, so a run's output does not
 * depend on the concurrency (I3).
 */

export interface AuditOutcome {
  verdict: Verdict;
  interventions: Intervention[];
  turnMicros: number[];
  /** What became of each turn tier 1 found ambiguous. */
  escalations: Escalation[];
}

function replay(call: Call, opts: AuditOptions): OnlineAudit {
  const online = new OnlineAudit(headerOf(call), opts);
  online.start();
  for (const turn of call.turns) online.push(turn);
  return online;
}

function outcome(online: OnlineAudit, verdict: Verdict): AuditOutcome {
  return { verdict, interventions: [...online.raised], turnMicros: online.turnMicros, escalations: [...online.escalations] };
}

/**
 * Audits one finished call by replaying it turn by turn, exactly as online mode would see it.
 * Synchronous: ambiguous turns go to human review. Use auditCallAsync() to send them to a tier-2 judge.
 */
export function auditCall(call: Call, opts: Omit<AuditOptions, "judge"> = {}): AuditOutcome {
  const online = replay(call, opts);
  return outcome(online, online.end());
}

/** Like auditCall(), but ambiguous turns go to `opts.judge` first. */
export async function auditCallAsync(call: Call, opts: AuditOptions = {}): Promise<AuditOutcome> {
  const online = replay(call, opts);
  return outcome(online, await online.endAsync());
}

export interface WorkItem {
  seq: number;
  call: Call;
  /** What the adapter did, for a call mapped from another format. */
  input?: InputInfo;
}

export interface DlqEntry {
  seq: number;
  source: string;
  /** 1-based line number in the source. */
  line: number;
  callId: string | null;
  reason: DlqReason;
  detail: string;
}

export interface DuplicateEntry {
  seq: number;
  source: string;
  line: number;
  callId: string;
  /** The record that was audited. */
  firstSeq: number;
}

export interface PipelineOptions {
  /** Workers pulling from the queue. Default 4. */
  concurrency?: number;
  /** Queue capacity, i.e. how far ingest may run ahead of the workers. Default 256. */
  queueCapacity?: number;
  /** Replaces the auditor, e.g. to add tiers or to test failure handling. `input` is set for calls the adapter mapped. */
  audit?: (call: Call, input?: InputInfo) => AuditOutcome | Promise<AuditOutcome>;
  /** Replaces the queue, e.g. with an adapter for an external broker. */
  queue?: Queue<WorkItem>;
}

export interface PipelineResult {
  /** In input order. */
  verdicts: Verdict[];
  /** In input order. */
  dlq: DlqEntry[];
  duplicates: DuplicateEntry[];
  interventions: Intervention[];
  /** In input order. */
  escalations: Escalation[];
  conservation: ConservationReport;
  blankLines: number;
  turns: number;
  turnMicros: number[];
  callMs: number[];
  queueHighWater: number | null;
  ms: number;
}

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export async function runPipeline(sources: readonly Source[], opts: PipelineOptions = {}): Promise<PipelineResult> {
  const started = performance.now();
  const concurrency = opts.concurrency ?? 4;
  if (!Number.isInteger(concurrency) || concurrency < 1) throw new RangeError(`concurrency must be a positive integer, got ${concurrency}`);
  const queue = opts.queue ?? new InMemoryQueue<WorkItem>(opts.queueCapacity ?? 256);
  const audit = opts.audit ?? ((call: Call, input?: InputInfo) => auditCall(call, { input }));
  const ledger = new Ledger();
  const idempotency = new IdempotencyStore();

  const verdicts: Array<{ seq: number; verdict: Verdict; interventions: Intervention[]; escalations: Escalation[] }> = [];
  const dlq: DlqEntry[] = [];
  const duplicates: DuplicateEntry[] = [];
  const where = new Map<number, { source: string; line: number }>();
  const turnMicros: number[] = [];
  const callMs: number[] = [];
  let turns = 0;
  let blankLines = 0;

  const worker = async (): Promise<void> => {
    for (;;) {
      const item = await queue.pop();
      if (item === undefined) return;
      const at = where.get(item.seq) ?? { source: "?", line: 0 };
      where.delete(item.seq);
      const t0 = performance.now();
      try {
        const out = await audit(item.call, item.input);
        verdicts.push({ seq: item.seq, verdict: out.verdict, interventions: out.interventions, escalations: out.escalations });
        for (const us of out.turnMicros) turnMicros.push(us);
        turns += item.call.turns.length;
        ledger.record(item.seq, "verdict");
      } catch (err) {
        // A call the auditor cannot handle is not passed: it goes to the DLQ for a human, and the run goes on.
        dlq.push({ seq: item.seq, ...at, callId: item.call.callId, reason: "audit_error", detail: message(err) });
        ledger.record(item.seq, "dlq");
      }
      callMs.push(performance.now() - t0);
    }
  };
  const workers = Array.from({ length: concurrency }, worker);

  try {
    for (const source of sources) {
      let line = 0;
      for await (const raw of source.lines) {
        line++;
        if (raw instanceof OversizedLine) {
          const seq = ledger.ingest();
          const detail = `${raw.length} characters (limit ${raw.limit})`;
          dlq.push({ seq, source: source.name, line, callId: null, reason: "line_too_long", detail });
          ledger.record(seq, "dlq");
          continue;
        }
        if (raw instanceof BadRecord) {
          const seq = ledger.ingest();
          dlq.push({ seq, source: source.name, line, callId: null, reason: raw.reason, detail: raw.detail });
          ledger.record(seq, "dlq");
          continue;
        }
        let parsed: ParseResult;
        if (raw instanceof ParsedRecord) {
          parsed = parseValue(raw.value);
        } else {
          const text = line === 1 ? raw.replace(/^﻿/, "") : raw;
          if (text.trim() === "") {
            blankLines++;
            continue;
          }
          parsed = parseLine(text);
        }
        const seq = ledger.ingest();
        if (!parsed.ok) {
          dlq.push({ seq, source: source.name, line, callId: parsed.callId, reason: parsed.reason, detail: parsed.detail });
          ledger.record(seq, "dlq");
          continue;
        }
        const { call } = parsed;
        const delivery = idempotency.check(call.callId, contentHash(call), seq);
        if (delivery.kind === "duplicate") {
          duplicates.push({ seq, source: source.name, line, callId: call.callId, firstSeq: delivery.firstSeq });
          ledger.record(seq, "duplicate");
          continue;
        }
        if (delivery.kind === "conflict") {
          const detail = `callId already delivered with different content (record ${delivery.firstSeq})`;
          dlq.push({ seq, source: source.name, line, callId: call.callId, reason: "conflict", detail });
          ledger.record(seq, "dlq");
          continue;
        }
        where.set(seq, { source: source.name, line });
        await queue.push(parsed.input ? { seq, call, input: parsed.input } : { seq, call });
      }
    }
  } finally {
    queue.close();
    await Promise.all(workers);
  }

  verdicts.sort((a, b) => a.seq - b.seq);
  dlq.sort((a, b) => a.seq - b.seq);
  duplicates.sort((a, b) => a.seq - b.seq);
  return {
    verdicts: verdicts.map((v) => v.verdict),
    dlq,
    duplicates,
    interventions: verdicts.flatMap((v) => v.interventions),
    escalations: verdicts.flatMap((v) => v.escalations),
    conservation: ledger.check({ verdicts: verdicts.length, dlq: dlq.length, duplicates: duplicates.length }),
    blankLines,
    turns,
    turnMicros,
    callMs,
    queueHighWater: queue instanceof InMemoryQueue ? queue.highWater : null,
    ms: performance.now() - started,
  };
}
