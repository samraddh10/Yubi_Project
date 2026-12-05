import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { availableParallelism } from "node:os";
import { join } from "node:path";
import type { LlmConfig } from "../config.ts";
import { FAMILIES, FAMILY_SET_NAMES, generateCalls, splitAcrossFamilies, writeDataset, type GeneratedCall } from "../generator/generate.ts";
import { deriveSeed } from "../generator/rng.ts";
import { auditCall, auditCallAsync, runPipeline, type PipelineOptions, type PipelineResult } from "../pipeline/auditor.ts";
import { fileSource } from "../pipeline/ingest.ts";
import type { Escalation } from "../pipeline/stream.ts";
import { AuditThreadPool, defaultConcurrency } from "../pipeline/threadPool.ts";
import { createGroqJudge, type Judge } from "../tiers/tier2Groq.ts";
import type { Call, Verdict } from "../types.ts";
import { evaluateSet, readTruths, type SetEval } from "./confusion.ts";
import { summarize, type LatencySummary } from "./latency.ts";
import { runLoad, type LoadOptions, type LoadReport, type LoadStep } from "./load.ts";
import { buildReport, environmentInfo, type RunReport } from "./report.ts";
import { bootstrapRatioInterval95, describeTrials, type Interval, type TrialStats } from "./stats.ts";
import { rate, type Rate } from "./wilson.ts";

/**
 * `bench`: the numbers behind the performance claims.
 * 1. Stress: N calls (a third each of families A, B and C) written to JSONL, then audited from disk, the production path
 *    (read, parse, validate, dedupe, audit). Reports throughput, latency percentiles, peak memory, I1, and accuracy
 *    per family at a sample size where the intervals are tight.
 * 2. Repeated trials: the same JSONL path, run again and again on one file. The spread across trials is the
 *    machine's run-to-run noise, so each figure is reported as a median with 95% intervals (see stats.ts).
 * 3. Concurrency sweep: the same calls at each worker count. Workers share one thread, so this shows the cost of
 *    the queue and scheduling, not parallel speed-up; it also checks I3 at scale (the same verdicts at every count).
 * 4. Open-loop load test: Poisson arrivals at multiples of the production rate, and a burst (see load.ts).
 * 5. Optional LLM sample: family B calls with ambiguous turns, judged by the real tier-2 model under the rate limiter.
 *    Reports agreement with the labels and judge latency. It spends real quota, so it runs only when asked.
 */

export interface BenchOptions {
  calls: number;
  seed: number;
  sweepCalls: number;
  concurrencies: readonly number[];
  outDir: string;
  /** Repeated trials of the stress path; 0 or absent skips them. */
  trials?: number;
  /** Calls per trial (a third each of families A, B and C). */
  trialCalls?: number;
  /** Thread counts to repeat the trials at (counts above 1 use worker threads); absent or [1] skips the scaling curve. */
  threads?: readonly number[];
  /** The open-loop load test; null or absent skips it. Its seed comes from `seed`. */
  load?: Omit<LoadOptions, "seed"> | null;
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

export interface TrialRun {
  wallMs: number;
  callsPerSec: number;
  turnsPerSec: number;
  perTurnMicros: LatencySummary;
  perCallMs: LatencySummary;
  conservationOk: boolean;
  /** SHA-256 of verdicts.jsonl as the run would write it. */
  verdictsSha256: string;
}

export interface TrialsReport {
  calls: number;
  trials: number;
  concurrency: number;
  runs: TrialRun[];
  callsPerSec: TrialStats;
  turnsPerSec: TrialStats;
  perTurnMicros: { p50: TrialStats; p95: TrialStats; p99: TrialStats };
  perCallMs: { p50: TrialStats; p95: TrialStats; p99: TrialStats };
  /** I1 held in every trial. */
  conservationOk: boolean;
  /** The verdicts were byte-identical in every trial (I3). */
  deterministic: boolean;
}

/** Trials at one thread count, against the one-thread trials. */
export interface ScalingPoint {
  threads: number;
  /** Calls in flight. */
  concurrency: number;
  runs: TrialRun[];
  callsPerSec: TrialStats;
  /** Median calls/s over the one-thread median, with a 95% bootstrap interval of that ratio. */
  speedup: number;
  speedupCi95: Interval;
  /** speedup / threads. */
  efficiency: number;
  /** The most calls waiting in the bounded queue in any trial: with threads, ingest can run ahead of the audit. */
  queueHighWater: number;
  conservationOk: boolean;
  /** Every trial's verdicts are byte-identical to the one-thread trials' (I3 across thread counts). */
  sameVerdicts: boolean;
}

export interface ScalingReport {
  calls: number;
  trials: number;
  /** Cores the machine offers; thread counts above it share cores. */
  cpus: number;
  /** Thread counts above 1; the one-thread point is the trials report. */
  points: ScalingPoint[];
  /** Verdicts identical across every trial and thread count. */
  deterministic: boolean;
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
  /** Null when skipped (--trials 0). */
  trials: TrialsReport | null;
  /** The same trials on worker threads; null when skipped (--trials 0, or --threads 1). */
  scaling: ScalingReport | null;
  /** Null when skipped (--sweep 0). */
  sweep: { calls: number; points: SweepPoint[]; deterministic: boolean } | null;
  /** Null when skipped (--load-seconds 0). */
  load: LoadReport | null;
  /** The burst again on the most threads in `threads`; null when skipped (no burst, or no thread count above 1). */
  loadThreads: LoadReport | null;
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
  const counts = splitAcrossFamilies(opts.calls);
  const t0 = performance.now();
  const datasets = FAMILIES.filter((family) => counts[family] > 0).map((family) => ({
    family,
    ...writeDataset({ n: counts[family], seed: opts.seed, family }, join(dataDir, family)),
  }));
  const generationMs = performance.now() - t0;
  log(`  generated ${opts.calls.toLocaleString("en-US")} calls in ${(generationMs / 1000).toFixed(1)} s → ${dataDir}`);

  const paths = datasets.map((d) => d.callsPath);
  const result = await runPipeline(paths.map((p) => fileSource(p)), { concurrency: 4 });
  const base = buildReport(result, { sources: paths, concurrency: 4 });
  const evaluation = datasets.map((d) => evaluateSet({ name: FAMILY_SET_NAMES[d.family], truths: readTruths(d.labelsPath) }, result.verdicts));
  return {
    calls: opts.calls,
    generationMs,
    run: { verdicts: base.verdicts, conservation: base.conservation, performance: base.performance, semantic: base.semantic, dlq: base.dlq },
    maxRssMb: process.resourceUsage().maxRSS / 1024,
    evaluation,
  };
}

const TRIAL_CONCURRENCY = 4;

/** Audits the trial files `count` times: in-process, or on a thread pool when `audit` is given. */
async function trialRuns(
  paths: readonly string[],
  count: number,
  opts: { concurrency: number; threads: number; audit?: PipelineOptions["audit"] },
  log: (line: string) => void,
): Promise<{ runs: TrialRun[]; queueHighWater: number }> {
  const runs: TrialRun[] = [];
  let queueHighWater = 0;
  for (let k = 0; k < count; k++) {
    const result = await runPipeline(paths.map((p) => fileSource(p)), { concurrency: opts.concurrency, audit: opts.audit });
    const p = buildReport(result, { sources: [...paths], concurrency: opts.concurrency, threads: opts.threads }).performance;
    runs.push({
      wallMs: p.wallMs,
      callsPerSec: p.callsPerSec,
      turnsPerSec: p.turnsPerSec,
      perTurnMicros: p.perTurnMicros,
      perCallMs: p.perCallMs,
      conservationOk: result.conservation.ok,
      verdictsSha256: sha256(jsonl(result.verdicts)),
    });
    queueHighWater = Math.max(queueHighWater, result.queueHighWater ?? 0);
    const where = opts.threads > 1 ? `${opts.threads} threads, ` : "";
    log(`  ${where}trial ${k + 1}/${count}: ${Math.round(p.callsPerSec).toLocaleString("en-US")} calls/s`);
  }
  return { runs, queueHighWater };
}

async function trials(opts: BenchOptions, log: (line: string) => void): Promise<{ trials: TrialsReport; scaling: ScalingReport | null }> {
  const count = opts.trials!;
  const calls = opts.trialCalls ?? 20_000;
  const counts = splitAcrossFamilies(calls);
  const paths = FAMILIES.filter((family) => counts[family] > 0).map(
    (family) => writeDataset({ n: counts[family], seed: opts.seed + 3, family }, join(opts.outDir, "data", "trials", family)).callsPath,
  );
  // Warm-up, so the first trial does not pay for JIT compilation when the stress run was skipped.
  const warm = Array.from(generateCalls({ n: 1000, seed: opts.seed + 3, family: "A" }), (g) => JSON.stringify(g.call));
  await runPipeline([{ name: "warm-up", lines: warm }], { concurrency: TRIAL_CONCURRENCY });

  const { runs } = await trialRuns(paths, count, { concurrency: TRIAL_CONCURRENCY, threads: 1 }, log);
  let measure = 0;
  const stats = (values: number[]) => describeTrials(values, deriveSeed(opts.seed, 0x7a1, ++measure));
  const pick = (f: (r: TrialRun) => number) => stats(runs.map(f));
  const single: TrialsReport = {
    calls,
    trials: count,
    concurrency: TRIAL_CONCURRENCY,
    runs,
    callsPerSec: pick((r) => r.callsPerSec),
    turnsPerSec: pick((r) => r.turnsPerSec),
    perTurnMicros: { p50: pick((r) => r.perTurnMicros.p50), p95: pick((r) => r.perTurnMicros.p95), p99: pick((r) => r.perTurnMicros.p99) },
    perCallMs: { p50: pick((r) => r.perCallMs.p50), p95: pick((r) => r.perCallMs.p95), p99: pick((r) => r.perCallMs.p99) },
    conservationOk: runs.every((r) => r.conservationOk),
    deterministic: new Set(runs.map((r) => r.verdictsSha256)).size <= 1,
  };

  const counts1 = (opts.threads ?? []).filter((t) => t > 1);
  if (counts1.length === 0) return { trials: single, scaling: null };
  const reference = runs[0]!.verdictsSha256;
  const base = runs.map((r) => r.callsPerSec);
  const points: ScalingPoint[] = [];
  for (const threads of counts1) {
    const pool = new AuditThreadPool({ threads });
    try {
      const concurrency = defaultConcurrency(threads);
      const audit: PipelineOptions["audit"] = (call, input) => pool.audit(call, input);
      // Warm-up: one untimed pass, so every thread has started and compiled its hot code before the first trial.
      await runPipeline(paths.map((p) => fileSource(p)), { concurrency, audit });
      const t = await trialRuns(paths, count, { concurrency, threads, audit }, log);
      const values = t.runs.map((r) => r.callsPerSec);
      const callsPerSec = stats(values);
      const speedup = callsPerSec.median / single.callsPerSec.median;
      points.push({
        threads,
        concurrency,
        runs: t.runs,
        callsPerSec,
        speedup,
        speedupCi95: bootstrapRatioInterval95(values, base, { seed: deriveSeed(opts.seed, 0x5ca1e, threads) }),
        efficiency: speedup / threads,
        queueHighWater: t.queueHighWater,
        conservationOk: t.runs.every((r) => r.conservationOk),
        sameVerdicts: t.runs.every((r) => r.verdictsSha256 === reference),
      });
    } finally {
      await pool.close();
    }
  }
  return {
    trials: single,
    scaling: { calls, trials: count, cpus: availableParallelism(), points, deterministic: single.deterministic && points.every((p) => p.sameVerdicts) },
  };
}

async function sweep(opts: BenchOptions): Promise<BenchReport["sweep"]> {
  const counts = splitAcrossFamilies(opts.sweepCalls);
  const lines = FAMILIES.flatMap((family) => Array.from(generateCalls({ n: counts[family], seed: opts.seed + 1, family }), (g) => JSON.stringify(g.call)));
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
    log(`Stress run: ${opts.calls.toLocaleString("en-US")} calls (a third each of families A, B and C), audited from JSONL files at concurrency 4`);
    stressReport = await stress(opts, log);
  }
  let trialsReport: BenchReport["trials"] = null;
  let scalingReport: BenchReport["scaling"] = null;
  if (opts.trials && opts.trials > 0) {
    const calls = opts.trialCalls ?? 20_000;
    const threads = opts.threads ?? [1];
    log(`Repeated trials: ${opts.trials} runs of the same ${calls.toLocaleString("en-US")}-call JSONL files at ${threads.join(", ")} thread(s)`);
    ({ trials: trialsReport, scaling: scalingReport } = await trials(opts, log));
  }
  let sweepReport: BenchReport["sweep"] = null;
  if (opts.sweepCalls > 0) {
    log(`Concurrency sweep: ${opts.sweepCalls.toLocaleString("en-US")} calls at ${opts.concurrencies.join(", ")} workers`);
    sweepReport = await sweep(opts);
  }
  let loadReport: BenchReport["load"] = null;
  let loadThreadsReport: BenchReport["loadThreads"] = null;
  if (opts.load) {
    log(`Open-loop load test: Poisson arrivals, ${opts.load.seconds} s per steady step`);
    loadReport = await runLoad({ ...opts.load, seed: opts.seed }, log);
    const most = Math.max(1, ...(opts.threads ?? []));
    if (most > 1 && opts.load.burstMultiple) {
      log(`  the burst again, on ${most} threads`);
      loadThreadsReport = await runLoad({ ...opts.load, multiples: [], threads: most, seed: opts.seed }, log);
    }
  }
  let sample: JudgeAgreement | null = null;
  if (opts.llmSample && opts.llmSample > 0) {
    const judge = opts.judge ?? (opts.llm ? createGroqJudge(opts.llm) : null);
    if (judge) sample = await llmSample(opts, judge, log);
    else log("  LLM sample skipped: no GROQ_API_KEY");
  }
  return {
    environment: { ...environmentInfo(4), seed: opts.seed },
    stress: stressReport,
    trials: trialsReport,
    scaling: scalingReport,
    sweep: sweepReport,
    load: loadReport,
    loadThreads: loadThreadsReport,
    llmSample: sample,
  };
}

const n = (x: number) => (Number.isFinite(x) ? Math.round(x).toLocaleString("en-US") : "-");
const ms = (x: number, d = 2) => (Number.isFinite(x) ? x.toFixed(d) : "-");
const pct = (x: number) => (Number.isFinite(x) ? `${(x * 100).toFixed(1)}%` : "-");

/** "3,482 [3,401–3,530]  mean 3,470 ± 48  CV 1.1%": median with its bootstrap interval, mean ± the t half-width. */
function trialLine(label: string, s: TrialStats, fmt: (x: number) => string): string {
  const half = (s.meanCi95.hi - s.meanCi95.lo) / 2;
  return `  ${label.padEnd(16)} ${fmt(s.median)} [${fmt(s.medianCi95.lo)}–${fmt(s.medianCi95.hi)}]  mean ${fmt(s.mean)} ± ${fmt(half)}  CV ${pct(s.cv)}`;
}

/** "11.6/s for 10 s" for a steady step; "116/s for 2 s → 11,574/s for 0.5 s → 116/s for 3 s" for a burst. */
function rates(s: LoadStep): string {
  if (s.segments.length === 1) return `${ms(s.segments[0]!.ratePerSec, 1)}/s for ${s.segments[0]!.seconds} s`;
  return s.segments.map((seg) => `${n(seg.ratePerSec)}/s for ${seg.seconds} s`).join(" → ");
}

function loadLine(s: LoadStep): string {
  const l = s.latencyMs;
  const lines = [
    `  ${s.name} (${rates(s)}): ${n(s.arrivals)} calls; arrival → verdict p50 ${ms(l.p50)} ms, p95 ${ms(l.p95)} ms, p99 ${ms(l.p99)} ms, max ${ms(l.max)} ms`,
    `    upstream backlog peak ${n(s.backlogHighWater)}, queue high water ${s.queueHighWater}/${s.queueCapacity}, ` +
      `pushes that waited for room ${n(s.blockedPushes)}; I1 ${s.conservation.ok ? "OK" : "BROKEN"}`,
  ];
  if (s.peak) {
    const p = s.peak;
    lines.push(`    ${n(p.arrivals)} calls arrived in the peak: p99 ${ms(p.latencyMs.p99)} ms; their backlog cleared ${n(Math.max(0, p.drainMs))} ms after the peak ended`);
  }
  return lines.join("\n");
}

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
  const t = r.trials;
  if (t) {
    lines.push(
      `Repeated trials: ${t.trials} × ${n(t.calls)} calls from JSONL at concurrency ${t.concurrency}; median [95% bootstrap interval], mean ± 95% t half-width, CV`,
      trialLine("calls/s", t.callsPerSec, n),
      trialLine("turns/s", t.turnsPerSec, n),
      trialLine("per turn p50 µs", t.perTurnMicros.p50, (x) => ms(x, 1)),
      trialLine("per turn p95 µs", t.perTurnMicros.p95, (x) => ms(x, 1)),
      trialLine("per turn p99 µs", t.perTurnMicros.p99, (x) => ms(x, 1)),
      trialLine("per call p50 ms", t.perCallMs.p50, (x) => ms(x, 3)),
      trialLine("per call p95 ms", t.perCallMs.p95, (x) => ms(x, 3)),
      trialLine("per call p99 ms", t.perCallMs.p99, (x) => ms(x, 3)),
      `  I1 in every trial: ${t.conservationOk ? "OK" : "BROKEN"}; verdicts byte-identical across trials: ${t.deterministic ? "yes" : "NO"}`,
    );
  }
  const sc = r.scaling;
  if (t && sc) {
    lines.push(
      `Thread scaling: the same trials on worker threads (${sc.cpus} cores); speed-up = median calls/s over the 1-thread median [95% bootstrap interval]`,
      `    1 thread : ${n(t.callsPerSec.median)} calls/s [${n(t.callsPerSec.medianCi95.lo)}–${n(t.callsPerSec.medianCi95.hi)}]`,
      ...sc.points.map(
        (p) =>
          `  ${String(p.threads).padStart(3)} threads: ${n(p.callsPerSec.median)} calls/s [${n(p.callsPerSec.medianCi95.lo)}–${n(p.callsPerSec.medianCi95.hi)}], ` +
          `speed-up ${ms(p.speedup)}× [${ms(p.speedupCi95.lo)}–${ms(p.speedupCi95.hi)}], efficiency ${pct(p.efficiency)}, queue high water ${p.queueHighWater}; I1 ${p.conservationOk ? "OK" : "BROKEN"}`,
      ),
      `  I3: verdicts byte-identical at every thread count: ${sc.deterministic ? "yes" : "NO"}`,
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
  const ld = r.load;
  if (ld) {
    lines.push(
      `Open-loop load (Poisson arrivals; latency from arrival to verdict; production = ${ms(ld.productionPerSec, 2)} calls/s; ${ld.concurrency} workers, one thread):`,
      ...ld.steps.map(loadLine),
      ...(r.loadThreads ? r.loadThreads.steps.map(loadLine) : []),
      `  verdicts under load identical to a batch run of the same calls: ${[...ld.steps, ...(r.loadThreads?.steps ?? [])].every((s) => s.sameVerdictsAsBatch) ? "yes" : "NO"}`,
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
