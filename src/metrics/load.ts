import { FAMILIES, generateCalls, splitAcrossFamilies } from "../generator/generate.ts";
import { deriveSeed } from "../generator/rng.ts";
import { auditCall, runPipeline, type AuditOutcome, type WorkItem } from "../pipeline/auditor.ts";
import type { InputInfo } from "../pipeline/adapter.ts";
import { AuditThreadPool, defaultConcurrency } from "../pipeline/threadPool.ts";
import type { Call } from "../types.ts";
import { InMemoryQueue } from "../pipeline/inMemoryQueue.ts";
import type { ConservationReport } from "../pipeline/ledger.ts";
import { PRODUCTION_CALLS_PER_SEC, poissonArrivals, type RateSegment } from "./arrivals.ts";
import { summarize, type LatencySummary } from "./latency.ts";

/**
 * Open-loop load test. The stress run is closed-loop: it hands over the next call only when there is room, so it
 * cannot show what happens when calls arrive faster than they are audited. Here every call gets an arrival time,
 * drawn in advance from a Poisson process, and is released at that time whatever the auditor is doing.
 * Latency runs from the scheduled arrival to the verdict, so time spent waiting behind a backlog counts
 * (no coordinated omission). Each step goes through the same pipeline as `run`: parse, validate, dedupe, bounded
 * queue, workers. It checks I1 per step, and that the verdicts equal a batch run of the same calls.
 */

export interface LoadOptions {
  /** Multiples of the production rate, one steady step each. */
  multiples: readonly number[];
  /** Length of each steady step, in seconds. */
  seconds: number;
  /** Peak multiple of the burst step; 0 or absent skips it. See burstSegments(). */
  burstMultiple?: number;
  /** The burst's shape; default DEFAULT_BURST (tests shorten it). */
  burstShape?: BurstShape;
  seed: number;
  /** Audit threads (1: in-process, the default). */
  threads?: number;
  /** Default: as `run` (4 in-process, 2 per thread with threads). */
  concurrency?: number;
  /** Default 256, as in `run`. */
  queueCapacity?: number;
}

export interface LoadStep {
  name: string;
  segments: RateSegment[];
  arrivals: number;
  /** Arrivals per second over the schedule. */
  offeredPerSec: number;
  scheduleMs: number;
  /** From the start of the schedule to the last verdict. */
  wallMs: number;
  /** Scheduled arrival → verdict, per audited call. */
  latencyMs: LatencySummary;
  /** From hand-off to the auditor until its verdict: the audit itself in-process; with threads, the round trip too. */
  serviceMs: LatencySummary;
  /** How late each record reached ingest after its arrival time: timer granularity, a busy thread, or a full queue. */
  sourceLagMs: LatencySummary;
  /**
   * The most calls that had arrived but were not yet taken in by ingest, at once: consumer lag, counted in calls.
   * Ingest and the workers share one thread, so ingest never runs far ahead of them; a backlog waits here, upstream
   * of the queue, as it would in a message broker.
   */
  backlogHighWater: number;
  queueCapacity: number;
  queueHighWater: number;
  /** Pushes that found the queue full and waited for a worker to make room (backpressure), and the time they waited. */
  blockedPushes: number;
  blockedMs: number;
  conservation: ConservationReport;
  /** The verdicts are identical, call by call, to a batch run of the same calls. */
  sameVerdictsAsBatch: boolean;
  /** Burst step only: the calls that arrived during the peak, and how long after the peak their backlog cleared. */
  peak?: { arrivals: number; latencyMs: LatencySummary; drainMs: number };
}

export interface LoadReport {
  productionPerSec: number;
  threads: number;
  concurrency: number;
  queueCapacity: number;
  steps: LoadStep[];
  /** I1 held and the verdicts matched the batch run in every step. */
  ok: boolean;
}

interface StepSpec {
  name: string;
  /** Seeds the arrival schedule: the same step gets the same arrivals in any run, on any thread count. */
  key: number;
  segments: RateSegment[];
  /** Index of the burst's peak segment. */
  peak?: number;
}

/** A burst: a baseline, a short peak, then the baseline again to watch the backlog clear. Rates are multiples of production. */
export interface BurstShape {
  baseMultiple: number;
  beforeSeconds: number;
  peakSeconds: number;
  afterSeconds: number;
}

/** 2 s at 100× the production rate, the peak for 0.5 s, then 3 s at 100×. */
export const DEFAULT_BURST: BurstShape = { baseMultiple: 100, beforeSeconds: 2, peakSeconds: 0.5, afterSeconds: 3 };

export function burstSegments(peakMultiple: number, shape: BurstShape = DEFAULT_BURST): RateSegment[] {
  const base = shape.baseMultiple * PRODUCTION_CALLS_PER_SEC;
  return [
    { ratePerSec: base, seconds: shape.beforeSeconds },
    { ratePerSec: peakMultiple * PRODUCTION_CALLS_PER_SEC, seconds: shape.peakSeconds },
    { ratePerSec: base, seconds: shape.afterSeconds },
  ];
}

const times = (m: number) => `${m.toLocaleString("en-US")}×`;

function stepSpecs(opts: LoadOptions): StepSpec[] {
  const on = (opts.threads ?? 1) > 1 ? ` on ${opts.threads} threads` : "";
  const steps: StepSpec[] = opts.multiples.map((m) => ({
    name: `${times(m)} production${on}`,
    key: m,
    segments: [{ ratePerSec: m * PRODUCTION_CALLS_PER_SEC, seconds: opts.seconds }],
  }));
  if (opts.burstMultiple && opts.burstMultiple > 0) {
    const key = 0xb0000000 + opts.burstMultiple;
    steps.push({ name: `burst to ${times(opts.burstMultiple)}${on}`, key, segments: burstSegments(opts.burstMultiple, opts.burstShape), peak: 1 });
  }
  return steps;
}

type Audit = (call: Call, input?: InputInfo) => AuditOutcome | Promise<AuditOutcome>;

/** `n` generated calls as JSONL lines, families A, B and C in turn, so every step sees the same mix. */
function callPool(n: number, seed: number): { ids: string[]; lines: string[] } {
  const counts = splitAcrossFamilies(n);
  const sources = FAMILIES.map((family) => generateCalls({ n: counts[family], seed, family }));
  const ids: string[] = [];
  const lines: string[] = [];
  while (lines.length < n) {
    for (const source of sources) {
      const next = source.next();
      if (next.done) continue;
      ids.push(next.value.call.callId);
      lines.push(JSON.stringify(next.value.call));
    }
  }
  return { ids, lines };
}

/** The bounded queue `run` uses, counting the pushes that had to wait for room. */
class MeteredQueue<T> extends InMemoryQueue<T> {
  blockedPushes = 0;
  blockedMs = 0;

  override async push(item: T): Promise<void> {
    if (this.size < this.capacity) return super.push(item);
    const t0 = performance.now();
    this.blockedPushes++;
    await super.push(item);
    this.blockedMs += performance.now() - t0;
  }
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function runStep(
  spec: StepSpec,
  arrivals: readonly number[],
  pool: { ids: string[]; lines: string[] },
  batch: ReadonlyMap<string, string>,
  run: { audit: Audit; concurrency: number; queueCapacity: number },
): Promise<LoadStep> {
  const { audit, concurrency, queueCapacity } = run;
  const n = arrivals.length;
  const index = new Map<string, number>();
  for (let i = 0; i < n; i++) index.set(pool.ids[i]!, i);
  const done = new Float64Array(n).fill(Number.NaN);
  const lag = new Float64Array(n);
  const service: number[] = [];
  const queue = new MeteredQueue<WorkItem>(queueCapacity);
  let t0 = performance.now();

  let backlogHighWater = 0;

  // Releases each line at its arrival time. A line that is already due is released at once, however far behind.
  async function* release(): AsyncGenerator<string> {
    t0 = performance.now();
    let arrived = 0;
    for (let i = 0; i < n; i++) {
      const due = t0 + arrivals[i]!;
      let now = performance.now();
      while (now < due) {
        await sleep(due - now);
        now = performance.now();
      }
      lag[i] = now - due;
      while (arrived < n && arrivals[arrived]! <= now - t0) arrived++;
      // Calls that have arrived and are still waiting behind this one.
      if (arrived - i - 1 > backlogHighWater) backlogHighWater = arrived - i - 1;
      yield pool.lines[i]!;
    }
  }

  const result = await runPipeline([{ name: spec.name, lines: release() }], {
    concurrency,
    queue,
    // The same audit `run` does, timed at the moment the verdict exists.
    audit: async (call, input) => {
      const start = performance.now();
      const out = await audit(call, input);
      const end = performance.now();
      service.push(end - start);
      const i = index.get(call.callId);
      if (i !== undefined) done[i] = end;
      return out;
    },
  });

  const latency: number[] = [];
  let last = t0;
  for (let i = 0; i < n; i++) {
    const d = done[i]!;
    if (Number.isNaN(d)) continue;
    latency.push(d - (t0 + arrivals[i]!));
    if (d > last) last = d;
  }
  let sameVerdictsAsBatch = result.verdicts.length === n;
  for (const v of result.verdicts) {
    if (!sameVerdictsAsBatch) break;
    sameVerdictsAsBatch = JSON.stringify(v) === batch.get(v.callId);
  }

  const scheduleMs = spec.segments.reduce((sum, s) => sum + s.seconds * 1000, 0);
  const step: LoadStep = {
    name: spec.name,
    segments: spec.segments,
    arrivals: n,
    offeredPerSec: scheduleMs > 0 ? n / (scheduleMs / 1000) : 0,
    scheduleMs,
    wallMs: last - t0,
    latencyMs: summarize(latency),
    serviceMs: summarize(service),
    sourceLagMs: summarize(Array.from(lag)),
    backlogHighWater,
    queueCapacity,
    queueHighWater: queue.highWater,
    blockedPushes: queue.blockedPushes,
    blockedMs: queue.blockedMs,
    conservation: result.conservation,
    sameVerdictsAsBatch,
  };
  if (spec.peak !== undefined) {
    const from = spec.segments.slice(0, spec.peak).reduce((sum, s) => sum + s.seconds * 1000, 0);
    const to = from + spec.segments[spec.peak]!.seconds * 1000;
    const peakLatency: number[] = [];
    let peakLast = t0 + to;
    for (let i = 0; i < n; i++) {
      if (arrivals[i]! < from || arrivals[i]! >= to || Number.isNaN(done[i]!)) continue;
      peakLatency.push(done[i]! - (t0 + arrivals[i]!));
      if (done[i]! > peakLast) peakLast = done[i]!;
    }
    step.peak = { arrivals: peakLatency.length, latencyMs: summarize(peakLatency), drainMs: peakLast - (t0 + to) };
  }
  return step;
}

export async function runLoad(opts: LoadOptions, log: (line: string) => void = () => {}): Promise<LoadReport> {
  const threads = opts.threads ?? 1;
  const concurrency = opts.concurrency ?? defaultConcurrency(threads);
  const queueCapacity = opts.queueCapacity ?? 256;
  const specs = stepSpecs(opts);
  // Each step's schedule depends on the step, not on its position or the thread count: a burst on threads replays the same arrivals.
  const schedules = specs.map((spec) => poissonArrivals(spec.segments, deriveSeed(opts.seed, 0x10ad, spec.key)));
  const calls = callPool(Math.max(0, ...schedules.map((s) => s.length)), opts.seed + 4);
  const threadPool = threads > 1 ? new AuditThreadPool({ threads }) : null;
  try {
    const audit: Audit = threadPool ? (call, input) => threadPool.audit(call, input) : (call, input) => auditCall(call, { input });
    // The reference: the same calls audited in-process as one batch. It also warms the JIT up before the first step.
    const reference = await runPipeline([{ name: "batch", lines: calls.lines }], { concurrency: 1 });
    const batch = new Map(reference.verdicts.map((v) => [v.callId, JSON.stringify(v)]));
    // With threads, one untimed pass warms every thread up too.
    if (threadPool) await runPipeline([{ name: "warm-up", lines: calls.lines }], { concurrency, audit });

    const steps: LoadStep[] = [];
    for (let i = 0; i < specs.length; i++) {
      const spec = specs[i]!;
      const rate = spec.segments.map((s) => s.ratePerSec.toFixed(1)).join(" → ");
      log(`  ${spec.name}: ${schedules[i]!.length.toLocaleString("en-US")} arrivals at ${rate} calls/s`);
      steps.push(await runStep(spec, schedules[i]!, calls, batch, { audit, concurrency, queueCapacity }));
    }
    return {
      productionPerSec: PRODUCTION_CALLS_PER_SEC,
      threads,
      concurrency,
      queueCapacity,
      steps,
      ok: steps.every((s) => s.conservation.ok && s.sameVerdictsAsBatch),
    };
  } finally {
    await threadPool?.close();
  }
}
