import { availableParallelism, cpus } from "node:os";
import type { PipelineResult } from "../pipeline/auditor.ts";
import type { Escalation } from "../pipeline/stream.ts";
import type { ConservationReport } from "../pipeline/ledger.ts";
import { POLICY_IDS, type PolicyId } from "../types.ts";
import type { SetEval } from "./confusion.ts";
import { summarize, type LatencySummary } from "./latency.ts";

/** The run summary written to out/report.json and printed to the console. */
export interface RunReport {
  input: { sources: string[]; records: number; blankLines: number };
  verdicts: { total: number; PASS: number; FAIL: number; NEEDS_REVIEW: number };
  /** Calls with at least one high-severity finding for the policy. */
  callsFailingPolicy: Record<PolicyId, number>;
  dlq: { total: number; byReason: Record<string, number> };
  duplicates: number;
  /**
   * The input adapter: calls mapped from another format, how often each tag (a renamed key, an assumed default,
   * a check that could not be made) occurred, and records it could not map (in the DLQ).
   */
  adapter: { calls: number; tags: Record<string, number>; refused: number };
  interventions: { total: number; byPolicy: Record<string, number> };
  /** The semantic tiers: turns tier 1 could not decide, and what became of them. */
  semantic: {
    tier2: string;
    ambiguousTurns: number;
    byPolicy: Record<string, number>;
    outcomes: Record<Escalation["outcome"], number>;
    /** Why turns went to review: no_tier2, cap, or a tier-2 failure such as tier2_timeout. */
    reviewCauses: Record<string, number>;
    /** Requests the judge answered or failed, and how long each took (rate-limit waits included). */
    judgeRequests: number;
    judgeMs: LatencySummary;
  };
  conservation: ConservationReport;
  performance: {
    wallMs: number;
    callsPerSec: number;
    turnsPerSec: number;
    perTurnMicros: LatencySummary;
    perCallMs: LatencySummary;
    queueHighWater: number | null;
  };
  /** `threads` audit threads (1: in-process) with `concurrency` calls in flight. */
  environment: { node: string; platform: string; arch: string; cpu: string; cpus: number; concurrency: number; threads: number };
  /** Accuracy per labelled set (development, held-out, fixtures, or --labels), when labels were given. */
  evaluation: SetEval[];
}

function countBy<T>(items: readonly T[], key: (item: T) => string): Record<string, number> {
  const out: Record<string, number> = {};
  for (const item of items) out[key(item)] = (out[key(item)] ?? 0) + 1;
  return Object.fromEntries(Object.entries(out).sort(([a], [b]) => a.localeCompare(b)));
}

/** Where the numbers were measured: runtime, CPU and worker count. */
export function environmentInfo(concurrency: number, threads = 1): RunReport["environment"] {
  return {
    node: process.version,
    platform: process.platform,
    arch: process.arch,
    cpu: cpus()[0]?.model.trim() ?? "unknown",
    cpus: availableParallelism(),
    concurrency,
    threads,
  };
}

export function buildReport(
  result: PipelineResult,
  meta: { sources: string[]; concurrency: number; threads?: number; tier2?: string; evaluation?: SetEval[] },
): RunReport {
  const verdicts = { total: result.verdicts.length, PASS: 0, FAIL: 0, NEEDS_REVIEW: 0 };
  const failing = Object.fromEntries(POLICY_IDS.map((p) => [p, 0])) as Record<PolicyId, number>;
  for (const v of result.verdicts) {
    verdicts[v.verdict]++;
    for (const p of new Set(v.findings.filter((f) => f.severity === "high").map((f) => f.policyId))) failing[p]++;
  }
  const seconds = result.ms / 1000;
  const outcomes: Record<Escalation["outcome"], number> = { violation: 0, cleared: 0, review: 0, moot: 0 };
  for (const e of result.escalations) outcomes[e.outcome]++;
  const asked = result.escalations.filter((e) => e.ms !== null);
  const adapted = result.verdicts.filter((v) => v.input !== undefined);
  return {
    input: { sources: meta.sources, records: result.conservation.ingested, blankLines: result.blankLines },
    verdicts,
    callsFailingPolicy: failing,
    dlq: { total: result.dlq.length, byReason: countBy(result.dlq, (d) => d.reason) },
    duplicates: result.duplicates.length,
    adapter: {
      calls: adapted.length,
      tags: countBy(
        adapted.flatMap((v) => v.input!),
        (t) => t,
      ),
      refused: result.dlq.filter((d) => d.detail.startsWith("adapter")).length,
    },
    interventions: { total: result.interventions.length, byPolicy: countBy(result.interventions, (i) => i.policyId) },
    semantic: {
      tier2: meta.tier2 ?? "off",
      ambiguousTurns: result.escalations.length,
      byPolicy: countBy(result.escalations, (e) => e.policyId),
      outcomes,
      reviewCauses: countBy(
        result.escalations.filter((e) => e.outcome === "review"),
        (e) => e.cause ?? "unknown",
      ),
      judgeRequests: asked.length,
      judgeMs: summarize(asked.map((e) => e.ms!)),
    },
    conservation: result.conservation,
    performance: {
      wallMs: result.ms,
      callsPerSec: seconds > 0 ? result.verdicts.length / seconds : 0,
      turnsPerSec: seconds > 0 ? result.turns / seconds : 0,
      perTurnMicros: summarize(result.turnMicros),
      perCallMs: summarize(result.callMs),
      queueHighWater: result.queueHighWater,
    },
    environment: environmentInfo(meta.concurrency, meta.threads),
    evaluation: meta.evaluation ?? [],
  };
}

const n = (x: number) => x.toLocaleString("en-US");
const fixed = (x: number, digits: number) => (Number.isFinite(x) ? x.toFixed(digits) : "-");
const pairs = (r: Record<string, number>) =>
  Object.entries(r)
    .map(([k, v]) => `${k} ${n(v)}`)
    .join(", ") || "none";

export function conservationLine(c: ConservationReport): string {
  const equation = `ingested ${n(c.ingested)} = ${n(c.verdicts)} verdicts + ${n(c.dlq)} DLQ + ${n(c.duplicates)} duplicates`;
  if (c.ok) return `I1 conservation: OK (${equation})`;
  const problems = [
    c.missingCount ? `${n(c.missingCount)} records with no outcome (e.g. ${c.missing.slice(0, 5).join(", ")})` : "",
    c.doubleCounted.length ? `records counted twice: ${c.doubleCounted.join(", ")}` : "",
    c.unknown.length ? `outcomes for unknown records: ${c.unknown.join(", ")}` : "",
    ...c.outputMismatch,
  ].filter(Boolean);
  return `I1 conservation: BROKEN (${equation}; ${problems.join("; ")})`;
}

/** The adapter line: printed only when a record came in another format, so a run on documented input looks as before. */
function adapterLine(a: RunReport["adapter"]): string[] {
  if (a.calls === 0 && a.refused === 0) return [];
  const assumed = Object.fromEntries(Object.entries(a.tags).filter(([t]) => !t.startsWith("mapped:") && !t.startsWith("speaker:") && !t.startsWith("format:")));
  return [`  adapter       ${n(a.calls)} calls mapped from other formats; defaults and skipped checks: ${pairs(assumed)}; ${n(a.refused)} refused (DLQ)`];
}

export function formatSummary(r: RunReport): string {
  const p = r.performance;
  return [
    `Audited ${n(r.input.records)} records from ${r.input.sources.join(", ")} in ${(p.wallMs / 1000).toFixed(2)} s (concurrency ${r.environment.concurrency}${r.environment.threads > 1 ? `, ${r.environment.threads} audit threads` : ""})`,
    `  verdicts      ${n(r.verdicts.total)}: PASS ${n(r.verdicts.PASS)}, FAIL ${n(r.verdicts.FAIL)}, NEEDS_REVIEW ${n(r.verdicts.NEEDS_REVIEW)}`,
    `  failing calls ${pairs(r.callsFailingPolicy)}`,
    `  interventions ${n(r.interventions.total)} raised mid-call (${pairs(r.interventions.byPolicy)})`,
    `  ambiguous     ${n(r.semantic.ambiguousTurns)} turns (${pairs(r.semantic.byPolicy)}) → ${pairs(r.semantic.outcomes)}`,
    `  tier 2        ${r.semantic.tier2}${r.semantic.judgeRequests ? `; ${n(r.semantic.judgeRequests)} requests, p50 ${fixed(r.semantic.judgeMs.p50, 0)} ms` : ""}`,
    `  DLQ           ${n(r.dlq.total)} (${pairs(r.dlq.byReason)}); duplicates suppressed ${n(r.duplicates)}`,
    ...adapterLine(r.adapter),
    `  throughput    ${n(Math.round(p.callsPerSec))} calls/s, ${n(Math.round(p.turnsPerSec))} turns/s`,
    `  per turn      p50 ${fixed(p.perTurnMicros.p50, 1)} µs, p95 ${fixed(p.perTurnMicros.p95, 1)} µs, p99 ${fixed(p.perTurnMicros.p99, 1)} µs`,
    `  ${conservationLine(r.conservation)}`,
  ].join("\n");
}
