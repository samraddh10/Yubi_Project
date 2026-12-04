import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { LlmConfig } from "../config.ts";
import { generateCalls, writeDataset, type GeneratedCall } from "../generator/generate.ts";
import { auditCall, auditCallAsync, runPipeline, type PipelineResult } from "../pipeline/auditor.ts";
import { fileSource } from "../pipeline/ingest.ts";
import type { Escalation } from "../pipeline/stream.ts";
import { createGroqJudge, type Judge } from "../tiers/tier2Groq.ts";
import type { Call, Verdict } from "../types.ts";
import { evaluateSet, readTruths, type SetEval } from "./confusion.ts";
import { summarize, type LatencySummary } from "./latency.ts";
import { buildReport, environmentInfo, type RunReport } from "./report.ts";
import { rate, type Rate } from "./wilson.ts";

/**
 * `bench`: the numbers behind the performance claims.
 * 1. Stress: N calls (half family A, half family B) written to JSONL, then audited from disk, the production path
 *    (read, parse, validate, dedupe, audit). Reports throughput, latency percentiles, peak memory, I1, and accuracy
 *    per family at a sample size where the intervals are tight.
 * 2. Concurrency sweep: the same calls at each worker count. Workers share one thread, so this shows the cost of
 *    the queue and scheduling, not parallel speed-up; it also checks I3 at scale (the same verdicts at every count).
 * 3. Optional LLM sample: family B calls with ambiguous turns, judged by the real tier-2 model under the rate limiter.
 *    Reports agreement with the labels and judge latency. It spends real quota, so it runs only when asked.
 */

export interface BenchOptions {
  calls: number;
  seed: number;
  sweepCalls: number;
  concurrencies: readonly number[];
  outDir: string;
  /** Ambiguous turns to send to the real judge; 0 or absent skips the sample. */
  llmSample?: number;
  llm?: LlmConfig | null;
  /** Replaces the Groq judge (tests). */
  judge?: Judge;
}

export interface SweepPoint {
  concurrency: number;
  callsPerSec: number;
  perCallMs: LatencySummary;
  queueHighWater: number | null;
  /** SHA-256 of verdicts.jsonl as the run would write it. */
  verdictsSha256: string;
}

export interface JudgeAgreement {
  /** Ambiguous turns sent to the judge, and what it said, against the turn-level labels. */
  turns: number;
  decided: number;
  agreement: Rate;
  /** violation & labelled, violation & not labelled, cleared & labelled, cleared & not labelled. */
  tp: number;
  fp: number;
  fn: number;
  tn: number;
  /** Turns the judge could not decide (timeouts, rate-limit refusals, bad output): they went to review. */
  failed: Record<string, number>;
  judgeMs: LatencySummary;
  /** Verdicts on the sampled calls without and with the judge. */
  verdictsWithout: Record<Verdict["verdict"], number>;
  verdictsWith: Record<Verdict["verdict"], number>;
  wallMs: number;
}

export interface BenchReport {
  environment: RunReport["environment"] & { seed: number };
  /** Null when skipped (--calls 0). */
  stress: {
    calls: number;
    generationMs: number;
    run: Pick<RunReport, "verdicts" | "conservation" | "performance" | "semantic" | "dlq">;
    maxRssMb: number;
    evaluation: SetEval[];
  } | null;
  /** Null when skipped (--sweep 0). */
  sweep: { calls: number; points: SweepPoint[]; deterministic: boolean } | null;
  llmSample: JudgeAgreement | null;
}

const jsonl = (items: readonly unknown[]) => items.map((x) => JSON.stringify(x) + "\n").join("");
const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
const countVerdicts = (verdicts: readonly Verdict[]) => {
  const out: Record<Verdict["verdict"], number> = { PASS: 0, FAIL: 0, NEEDS_REVIEW: 0 };
  for (const v of verdicts) out[v.verdict]++;
  return out;
};

async function stress(opts: BenchOptions, log: (line: string) => void): Promise<NonNullable<BenchReport["stress"]>> {
  const dataDir = join(opts.outDir, "data");
  const half = Math.floor(opts.calls / 2);
  const t0 = performance.now();
  const a = writeDataset({ n: opts.calls - half, seed: opts.seed, family: "A" }, join(dataDir, "A"));
  const b = writeDataset({ n: half, seed: opts.seed, family: "B" }, join(dataDir, "B"));
  const generationMs = performance.now() - t0;
  log(`  generated ${opts.calls.toLocaleString("en-US")} calls in ${(generationMs / 1000).toFixed(1)} s → ${dataDir}`);

  const result = await runPipeline([fileSource(a.callsPath), fileSource(b.callsPath)], { concurrency: 4 });
  const base = buildReport(result, { sources: [a.callsPath, b.callsPath], concurrency: 4 });
  const evaluation = [
    evaluateSet({ name: "family A (development)", truths: readTruths(a.labelsPath) }, result.verdicts),
    evaluateSet({ name: "family B (held-out)", truths: readTruths(b.labelsPath) }, result.verdicts),
  ];
  return {
    calls: opts.calls,
    generationMs,
    run: { verdicts: base.verdicts, conservation: base.conservation, performance: base.performance, semantic: base.semantic, dlq: base.dlq },
    maxRssMb: process.resourceUsage().maxRSS / 1024,
    evaluation,
  };
}

async function sweep(opts: BenchOptions): Promise<BenchReport["sweep"]> {
  const half = Math.floor(opts.sweepCalls / 2);
  const lines = [
    ...Array.from(generateCalls({ n: opts.sweepCalls - half, seed: opts.seed + 1, family: "A" }), (g) => JSON.stringify(g.call)),
    ...Array.from(generateCalls({ n: half, seed: opts.seed + 1, family: "B" }), (g) => JSON.stringify(g.call)),
  ];
  // Warm-up, so the first point does not pay for JIT compilation.
  await runPipeline([{ name: "warm-up", lines: lines.slice(0, 1000) }], { concurrency: 1 });
  const points: SweepPoint[] = [];
  for (const concurrency of opts.concurrencies) {
    const result: PipelineResult = await runPipeline([{ name: "sweep", lines }], { concurrency });
    points.push({
      concurrency,
      callsPerSec: result.verdicts.length / (result.ms / 1000),
      perCallMs: summarize(result.callMs),
      queueHighWater: result.queueHighWater,
      verdictsSha256: sha256(jsonl(result.verdicts)),
    });
  }
  return { calls: lines.length, points, deterministic: new Set(points.map((p) => p.verdictsSha256)).size === 1 };
}

/** Family B calls whose ambiguous turns add up to at least `sample`, counted as the judge would get them (capped per call). */
function pickSample(sample: number, seed: number, maxPerCall: number): GeneratedCall[] {
  const chosen: GeneratedCall[] = [];
  let turns = 0;
  for (const g of generateCalls({ n: 50_000, seed: seed + 2, family: "B" })) {
    const pending = auditCall(g.call).escalations.filter((e) => e.outcome === "review").length;
    if (pending === 0) continue;
    chosen.push(g);
    turns += Math.min(pending, maxPerCall);
    if (turns >= sample) break;
  }
  return chosen;
}

async function llmSample(opts: BenchOptions, judge: Judge, log: (line: string) => void): Promise<JudgeAgreement> {
  const maxPerCall = opts.llm?.maxEscalationsPerCall ?? 4;
  const chosen = pickSample(opts.llmSample!, opts.seed, maxPerCall);
  log(`  LLM sample: ${chosen.length} family B calls with ambiguous turns; judging under the rate limiter...`);
  const lines = chosen.map((g) => JSON.stringify(g.call));
  const without = await runPipeline([{ name: "llm-sample", lines }], { concurrency: 1 });
  const t0 = performance.now();
  const withJudge = await runPipeline([{ name: "llm-sample", lines }], {
    concurrency: 2,
    audit: (call: Call) => auditCallAsync(call, { judge, maxEscalations: maxPerCall }),
  });
  const wallMs = performance.now() - t0;

  const labels = new Map(chosen.map((g) => [g.label.callId, g.label]));
  // Every ambiguous turn the judge was asked about (moot ones had nothing to decide; capped ones were never sent).
  const asked = withJudge.escalations.filter((e: Escalation) => e.outcome !== "moot" && e.cause !== "cap");
  let tp = 0;
  let fp = 0;
  let fn = 0;
  let tn = 0;
  const failed: Record<string, number> = {};
  for (const e of asked) {
    const labelled = labels.get(e.callId)!.violations.some((v) => v.policyId === e.policyId && v.turnIndex === e.turnIndex);
    if (e.outcome === "violation") labelled ? tp++ : fp++;
    else if (e.outcome === "cleared") labelled ? fn++ : tn++;
    else failed[e.cause ?? "unknown"] = (failed[e.cause ?? "unknown"] ?? 0) + 1;
  }
  const decided = tp + fp + fn + tn;
  return {
    turns: asked.length,
    decided,
    agreement: rate(tp + tn, decided),
    tp,
    fp,
    fn,
    tn,
    failed,
    // Latency of the answers the judge gave; refusals by the limiter take no time and would drag p50 to 0.
    judgeMs: summarize(asked.filter((e) => (e.outcome === "violation" || e.outcome === "cleared") && e.ms !== null).map((e) => e.ms!)),
    verdictsWithout: countVerdicts(without.verdicts),
    verdictsWith: countVerdicts(withJudge.verdicts),
    wallMs,
  };
}

export async function runBench(opts: BenchOptions, log: (line: string) => void = () => {}): Promise<BenchReport> {
  mkdirSync(opts.outDir, { recursive: true });
  let stressReport: BenchReport["stress"] = null;
  if (opts.calls > 0) {
    log(`Stress run: ${opts.calls.toLocaleString("en-US")} calls (half family A, half family B), audited from JSONL files at concurrency 4`);
    stressReport = await stress(opts, log);
  }
  let sweepReport: BenchReport["sweep"] = null;
  if (opts.sweepCalls > 0) {
    log(`Concurrency sweep: ${opts.sweepCalls.toLocaleString("en-US")} calls at ${opts.concurrencies.join(", ")} workers`);
    sweepReport = await sweep(opts);
  }
  let sample: JudgeAgreement | null = null;
  if (opts.llmSample && opts.llmSample > 0) {
    const judge = opts.judge ?? (opts.llm ? createGroqJudge(opts.llm) : null);
    if (judge) sample = await llmSample(opts, judge, log);
    else log("  LLM sample skipped: no GROQ_API_KEY");
  }
  return { environment: { ...environmentInfo(4), seed: opts.seed }, stress: stressReport, sweep: sweepReport, llmSample: sample };
}

const n = (x: number) => (Number.isFinite(x) ? Math.round(x).toLocaleString("en-US") : "-");
const ms = (x: number, d = 2) => (Number.isFinite(x) ? x.toFixed(d) : "-");

export function formatBench(r: BenchReport): string {
  const lines = [
    `Environment: ${r.environment.cpu}, ${r.environment.cpus} cores, Node ${r.environment.node} (${r.environment.platform}/${r.environment.arch}), seed ${r.environment.seed}`,
  ];
  const s = r.stress;
  if (s) {
    const p = s.run.performance;
    lines.push(
      `Stress: ${n(s.calls)} calls (+${(s.generationMs / 1000).toFixed(1)} s to generate)`,
      `  audited in ${(p.wallMs / 1000).toFixed(1)} s: ${n(p.callsPerSec)} calls/s, ${n(p.turnsPerSec)} turns/s, peak RSS ${n(s.maxRssMb)} MB`,
      `  per turn  p50 ${ms(p.perTurnMicros.p50, 1)} µs, p95 ${ms(p.perTurnMicros.p95, 1)} µs, p99 ${ms(p.perTurnMicros.p99, 1)} µs`,
      `  per call  p50 ${ms(p.perCallMs.p50)} ms, p95 ${ms(p.perCallMs.p95)} ms, p99 ${ms(p.perCallMs.p99)} ms (time in a worker, queue wait excluded)`,
      `  verdicts  PASS ${n(s.run.verdicts.PASS)}, FAIL ${n(s.run.verdicts.FAIL)}, NEEDS_REVIEW ${n(s.run.verdicts.NEEDS_REVIEW)}; ambiguous turns ${n(s.run.semantic.ambiguousTurns)}`,
      `  I1 conservation: ${s.run.conservation.ok ? "OK" : "BROKEN"} (ingested ${n(s.run.conservation.ingested)})`,
      ...s.evaluation.map(
        (e) =>
          `  ${e.name}: micro precision ${ms(e.micro.precision.value, 3)} (${ms(e.micro.precision.ci.lo, 3)}–${ms(e.micro.precision.ci.hi, 3)}), ` +
          `recall ${ms(e.micro.recall.value, 3)} (${ms(e.micro.recall.ci.lo, 3)}–${ms(e.micro.recall.ci.hi, 3)}), ` +
          `missed violations ${ms(e.callLevel.missedViolations.value, 3)}, false alarms ${ms(e.callLevel.falseAlarms.value, 3)}`,
      ),
    );
  }
  const w = r.sweep;
  if (w) {
    lines.push(
      `Concurrency sweep (${n(w.calls)} calls; one thread, so this measures overhead, not speed-up):`,
      ...w.points.map((pt) => `  ${String(pt.concurrency).padStart(3)} workers: ${n(pt.callsPerSec)} calls/s, per call p99 ${ms(pt.perCallMs.p99)} ms, queue high water ${pt.queueHighWater ?? "-"}`),
      `  I3: verdicts byte-identical at every worker count: ${w.deterministic ? "yes" : "NO"}`,
    );
  }
  const l = r.llmSample;
  if (l) {
    lines.push(
      `LLM sample: ${n(l.turns)} ambiguous turns sent to the judge in ${(l.wallMs / 1000).toFixed(0)} s; ${n(l.decided)} decided, failures ${JSON.stringify(l.failed)}`,
      `  agreement with labels ${ms(l.agreement.value, 3)} (${ms(l.agreement.ci.lo, 3)}–${ms(l.agreement.ci.hi, 3)}): TP ${l.tp}, FP ${l.fp}, FN ${l.fn}, TN ${l.tn}`,
      `  judge latency p50 ${n(l.judgeMs.p50)} ms, p95 ${n(l.judgeMs.p95)} ms, max ${n(l.judgeMs.max)} ms`,
      `  sampled calls without judge ${JSON.stringify(l.verdictsWithout)} → with judge ${JSON.stringify(l.verdictsWith)}`,
    );
  }
  return lines.join("\n");
}
