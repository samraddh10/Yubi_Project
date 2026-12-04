import { availableParallelism } from "node:os";
import type { PipelineResult } from "../pipeline/auditor.ts";
import type { ConservationReport } from "../pipeline/ledger.ts";
import { POLICY_IDS, type PolicyId } from "../types.ts";
import { summarize, type LatencySummary } from "./latency.ts";

/** The run summary written to out/report.json and printed to the console. */
export interface RunReport {
  input: { sources: string[]; records: number; blankLines: number };
  verdicts: { total: number; PASS: number; FAIL: number; NEEDS_REVIEW: number };
  /** Calls with at least one high-severity finding for the policy. */
  callsFailingPolicy: Record<PolicyId, number>;
  dlq: { total: number; byReason: Record<string, number> };
  duplicates: number;
  interventions: { total: number; byPolicy: Record<string, number> };
  conservation: ConservationReport;
  performance: {
    wallMs: number;
    callsPerSec: number;
    turnsPerSec: number;
    perTurnMicros: LatencySummary;
    perCallMs: LatencySummary;
    queueHighWater: number | null;
  };
  environment: { node: string; platform: string; arch: string; cpus: number; concurrency: number };
}

function countBy<T>(items: readonly T[], key: (item: T) => string): Record<string, number> {
  const out: Record<string, number> = {};
  for (const item of items) out[key(item)] = (out[key(item)] ?? 0) + 1;
  return Object.fromEntries(Object.entries(out).sort(([a], [b]) => a.localeCompare(b)));
}

export function buildReport(result: PipelineResult, meta: { sources: string[]; concurrency: number }): RunReport {
  const verdicts = { total: result.verdicts.length, PASS: 0, FAIL: 0, NEEDS_REVIEW: 0 };
  const failing = Object.fromEntries(POLICY_IDS.map((p) => [p, 0])) as Record<PolicyId, number>;
  for (const v of result.verdicts) {
    verdicts[v.verdict]++;
    for (const p of new Set(v.findings.filter((f) => f.severity === "high").map((f) => f.policyId))) failing[p]++;
  }
  const seconds = result.ms / 1000;
  return {
    input: { sources: meta.sources, records: result.conservation.ingested, blankLines: result.blankLines },
    verdicts,
    callsFailingPolicy: failing,
    dlq: { total: result.dlq.length, byReason: countBy(result.dlq, (d) => d.reason) },
    duplicates: result.duplicates.length,
    interventions: { total: result.interventions.length, byPolicy: countBy(result.interventions, (i) => i.policyId) },
    conservation: result.conservation,
    performance: {
      wallMs: result.ms,
      callsPerSec: seconds > 0 ? result.verdicts.length / seconds : 0,
      turnsPerSec: seconds > 0 ? result.turns / seconds : 0,
      perTurnMicros: summarize(result.turnMicros),
      perCallMs: summarize(result.callMs),
      queueHighWater: result.queueHighWater,
    },
    environment: {
      node: process.version,
      platform: process.platform,
      arch: process.arch,
      cpus: availableParallelism(),
      concurrency: meta.concurrency,
    },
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

export function formatSummary(r: RunReport): string {
  const p = r.performance;
  return [
    `Audited ${n(r.input.records)} records from ${r.input.sources.join(", ")} in ${(p.wallMs / 1000).toFixed(2)} s (concurrency ${r.environment.concurrency})`,
    `  verdicts      ${n(r.verdicts.total)}: PASS ${n(r.verdicts.PASS)}, FAIL ${n(r.verdicts.FAIL)}, NEEDS_REVIEW ${n(r.verdicts.NEEDS_REVIEW)}`,
    `  failing calls ${pairs(r.callsFailingPolicy)}`,
    `  interventions ${n(r.interventions.total)} raised mid-call (${pairs(r.interventions.byPolicy)})`,
    `  DLQ           ${n(r.dlq.total)} (${pairs(r.dlq.byReason)}); duplicates suppressed ${n(r.duplicates)}`,
    `  throughput    ${n(Math.round(p.callsPerSec))} calls/s, ${n(Math.round(p.turnsPerSec))} turns/s`,
    `  per turn      p50 ${fixed(p.perTurnMicros.p50, 1)} µs, p95 ${fixed(p.perTurnMicros.p95, 1)} µs, p99 ${fixed(p.perTurnMicros.p99, 1)} µs`,
    `  ${conservationLine(r.conservation)}`,
  ].join("\n");
}
