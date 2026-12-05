import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { availableParallelism } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describeLlm, llmConfigFromEnv } from "./config.ts";
import { startDashboard } from "./dashboard/server.ts";
import { ALL_FAMILIES, FAMILY_SET_NAMES, generateCalls, writeDataset, type Family } from "./generator/generate.ts";
import { formatBench, runBench } from "./metrics/bench.ts";
import { evaluateSet, formatEvaluation, readTruths, type LabelledSet, type Truth } from "./metrics/confusion.ts";
import { buildReport, formatSummary } from "./metrics/report.ts";
import { auditCallAsync, runPipeline, type PipelineOptions } from "./pipeline/auditor.ts";
import { fileSource, inputSources, type Source } from "./pipeline/ingest.ts";
import { AuditThreadPool, MAX_THREADS, defaultConcurrency } from "./pipeline/threadPool.ts";
import { createGroqJudge } from "./tiers/tier2Groq.ts";

/** Commands the CLI understands. Later phases fill in the real work behind each one. */
export const COMMANDS = ["run", "generate", "bench", "serve"] as const;
export type Command = (typeof COMMANDS)[number];

/** The flags each command accepts. Anything else is an error, so a typo is never silently ignored. */
const FLAGS: Readonly<Record<Command, readonly string[]>> = {
  run: ["input", "labels", "generate", "held-out", "fresh", "unseen", "seed", "no-fixtures", "concurrency", "threads", "out", "no-llm"],
  generate: ["n", "seed", "family", "out"],
  bench: ["calls", "seed", "trials", "trial-calls", "threads", "sweep", "concurrency", "load", "load-seconds", "burst", "llm-sample", "out"],
  serve: ["input", "labels", "generate", "held-out", "fresh", "unseen", "seed", "no-fixtures", "concurrency", "port", "host", "pace"],
};

export const USAGE = `voice-agent-audit: audits voice-agent call transcripts against safety policies.

Usage: node dist/cli.js <command> [flags]
       docker run --rm voice-agent-audit <command> [flags]

Commands:
  run        Audit calls (the default command). Without --input it audits a sample: generated family A and
             family B and family C calls (development sets), family D calls (held-out), then the hand-written
             adversarial and malformed fixtures, and scores each set against its ground truth.
               --input <path|->     calls to audit: JSONL (any extension but .json/.txt; "-" reads stdin),
                                    a .json file (a list of calls, or one), a .txt transcript ("Agent: …"
                                    lines), or a directory of such files. Other shapes are mapped by the
                                    input adapter; see README "Input format"
               --labels <file>      ground truth for --input (labels.jsonl format), to score the run
               --generate <n>       family A calls in the sample (default 2000)
               --held-out <n>       family B calls in the sample (default 2000; held out until the R1–R5 fixes)
               --fresh <n>          family C calls in the sample (default 2000; held out until the R8 fixes)
               --unseen <n>         family D calls in the sample, the held-out set (default 2000)
               --seed <s>           generator seed for the sample (default 42)
               --no-fixtures        leave the fixtures out of the sample
               --concurrency <k>    calls audited at once (default 4; with --threads, 2 × threads)
               --threads <n>        audit on n worker threads, i.e. n cores (default 1: in-process). Same
                                    verdicts at any count; tier 2 stays off, so it needs --no-llm with a key
               --out <dir>          output folder (default out)
               --no-llm             keep tier 2 off even when GROQ_API_KEY is set
             Writes report.json, verdicts.jsonl, dlq.jsonl and interventions.jsonl.
             Labels are read only after the audit, to score it; the auditor never sees them.
  generate   Write a synthetic dataset: calls.jsonl plus ground truth in labels.jsonl.
               --n <n> (default 2000)  --seed <s> (default 42)  --family A|B|C|D  --out <dir> (default out/data)
  bench      Benchmarks: a stress run audited from JSONL files (throughput, latency percentiles, peak memory,
             I1, accuracy per family), repeated trials with 95% intervals, a concurrency sweep that also checks
             I3, an open-loop load test (Poisson arrivals, latency from arrival to verdict, backpressure, I1 under
             load), and an optional LLM sample.
               --calls <n>          stress-run calls, a third each of families A, B and C (default 100000; 0 skips)
               --seed <s>           (default 42)
               --trials <n>         repeated trials of the stress path on one file (default 5; 0 skips)
               --trial-calls <n>    calls per trial (default 20000)
               --threads <list>     repeat the trials on worker threads, comma-separated, for a scaling curve;
                                    the burst is also replayed on the largest count (default 1,2,4,8, capped
                                    at the machine's cores; 1 skips)
               --sweep <n>          calls per concurrency-sweep point (default 10000; 0 skips)
               --concurrency <list> sweep worker counts, comma-separated (default 1,2,4,8,16)
               --load <list>        load-test rates as multiples of production (100,000 calls/day), comma-separated
                                    (default 10,100,1000)
               --load-seconds <s>   length of each load step (default 10; 0 skips the load test)
               --burst <x>          burst peak, a multiple of production held for 0.5 s between 100× stretches
                                    (default 10000; 0 skips the burst)
               --llm-sample <n>     judge about n ambiguous family B turns with the real tier-2 model (default 0;
                                    needs GROQ_API_KEY and spends real quota)
               --out <dir>          output folder (default out/bench): bench.json and the generated data
  serve      Live dashboard: audits the same input as run (tier 2 off) and streams each verdict to a web page;
             click a call to see its transcript with the evidence marked.
               --port <p>           (default 8080)   --host <h> (default 127.0.0.1; 0.0.0.0 in Docker)
               --pace <ms>          pause per call and worker, to watch the audit call by call (default 0: full speed)
               plus run's input flags: --input, --labels, --generate, --held-out, --fresh, --unseen, --seed, --no-fixtures, --concurrency

Environment (all optional; without GROQ_API_KEY, turns tier 1 cannot decide go to human review):
  GROQ_API_KEY        turns on tier 2, the LLM judge for ambiguous P7/P8 turns
  GROQ_MODEL          default openai/gpt-oss-20b
  LLM_RPM, LLM_TPM, LLM_DAILY_BUDGET, LLM_MAX_WAIT_MS, LLM_TIMEOUT_MS, LLM_MAX_RETRIES,
  LLM_BREAKER_FAILURES, LLM_MAX_ESCALATIONS_PER_CALL, LLM_MAX_COMPLETION_TOKENS   client-side limits

Exit codes: 0 done, 1 conservation (I1) broken, 2 bad arguments or I/O error.`;

export interface ParsedArgs {
  command: Command;
  flags: Record<string, string | boolean>;
}

/**
 * Parses `<command> [--flag value | --switch]...`.
 * No command means `run`, so `docker run <image>` does the end-to-end audit by default.
 */
export function parseArgs(argv: readonly string[]): ParsedArgs {
  const [first, ...rest] = argv;
  const hasCommand = first !== undefined && !first.startsWith("--");
  const name = hasCommand ? first : "run";
  if (!(COMMANDS as readonly string[]).includes(name)) {
    throw new Error(`Unknown command "${name}". Expected one of: ${COMMANDS.join(", ")}`);
  }

  const tokens = hasCommand ? rest : argv;
  const flags: Record<string, string | boolean> = {};
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]!;
    if (!token.startsWith("--")) throw new Error(`Unexpected argument "${token}"`);
    const key = token.slice(2);
    const next = tokens[i + 1];
    if (next !== undefined && !next.startsWith("--")) {
      flags[key] = next;
      i++;
    } else {
      flags[key] = true;
    }
  }
  return { command: name as Command, flags };
}

/** Reads an integer flag, with a default and an inclusive range. */
export function intFlag(flags: ParsedArgs["flags"], name: string, fallback: number, min: number, max: number): number {
  const raw = flags[name];
  if (raw === undefined) return fallback;
  const value = typeof raw === "string" ? Number(raw) : NaN;
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new Error(`--${name} must be an integer from ${min} to ${max}, got "${String(raw)}"`);
  }
  return value;
}

function stringFlag(flags: ParsedArgs["flags"], name: string, fallback: string): string {
  const raw = flags[name];
  if (raw === undefined) return fallback;
  if (typeof raw !== "string") throw new Error(`--${name} needs a value`);
  return raw;
}

/** A flag that takes no value. */
function switchFlag(flags: ParsedArgs["flags"], name: string): boolean {
  const raw = flags[name];
  if (raw === undefined) return false;
  if (raw !== true) throw new Error(`--${name} takes no value, got "${raw}"`);
  return true;
}

/** Rejects flags the command does not know, naming the ones it does. */
export function checkFlags(command: Command, flags: ParsedArgs["flags"]): void {
  const known = FLAGS[command];
  for (const name of Object.keys(flags)) {
    if (known.includes(name)) continue;
    const valid = known.length ? known.map((f) => `--${f}`).join(", ") : "none";
    throw new Error(`Unknown flag --${name} for "${command}". Valid flags: ${valid}. See --help.`);
  }
}

function generate(flags: ParsedArgs["flags"]): number {
  const n = intFlag(flags, "n", 2000, 1, 1_000_000);
  const seed = intFlag(flags, "seed", 42, 0, 0xffffffff);
  const family = stringFlag(flags, "family", "A");
  if (!(ALL_FAMILIES as readonly string[]).includes(family)) {
    throw new Error(`Unknown family "${family}". Available: ${ALL_FAMILIES.join(", ")}`);
  }
  const out = stringFlag(flags, "out", "out/data");
  const summary = writeDataset({ n, seed, family: family as Family }, out);
  const mix = Object.entries(summary.counts)
    .map(([kind, count]) => `${kind} ${count}`)
    .join(", ");
  console.log(`Generated ${summary.n} calls (family ${family}, seed ${seed}) in ${summary.ms.toFixed(0)} ms, all schema-valid.`);
  console.log(`  mix: ${mix}`);
  console.log(`  ${summary.callsPath}`);
  console.log(`  ${summary.labelsPath}`);
  return 0;
}

/** The hand-written fixtures that ship with the sample run: adversarial calls, then malformed and redelivered records. */
export const FIXTURES_DIR = fileURLToPath(new URL("../tests/fixtures/", import.meta.url));
const SAMPLE_FIXTURES = ["adversarial.jsonl", "malformed.jsonl"];
/** Ground truth for adversarial.jsonl, kept in its own file like labels.jsonl. */
const FIXTURE_LABELS = "adversarial.labels.jsonl";

/**
 * Generated calls as JSONL lines, so they go through the same ingest path as a file.
 * Each label goes into `truths`, which only the scoring step reads, after the audit (I7).
 */
function* generatedLines(family: Family, n: number, seed: number, truths: Map<string, Truth>): Generator<string> {
  for (const { call, label } of generateCalls({ n, seed, family })) {
    truths.set(label.callId, label);
    yield JSON.stringify(call);
  }
}


function jsonl(items: readonly unknown[]): string {
  return items.map((x) => JSON.stringify(x) + "\n").join("");
}

/**
 * What `run` and `serve` audit: `--input <file|->` (scored with `--labels` if given), or by default the sample:
 * `--generate N` family A, `--held-out N` family B, `--fresh N` family C and `--unseen N` family D calls (seed `--seed`),
 * then the hand-written fixtures.
 * Each labelled set is returned with its ground truth, for scoring after the audit.
 */
function auditInput(flags: ParsedArgs["flags"]): { sources: Source[]; sets: LabelledSet[] } {
  const sources: Source[] = [];
  const sets: LabelledSet[] = [];
  const noFixtures = switchFlag(flags, "no-fixtures");
  if (flags.input !== undefined) {
    const sampleFlags = ["generate", "held-out", "fresh", "unseen", "seed", "no-fixtures"].filter((f) => flags[f] !== undefined);
    if (sampleFlags.length) throw new Error(`--input cannot be combined with ${sampleFlags.map((f) => `--${f}`).join(", ")}, which shape the built-in sample`);
    const input = stringFlag(flags, "input", "-");
    if (input !== "-" && !existsSync(input)) throw new Error(`--input file not found: ${input}`);
    const found = inputSources(input);
    if (found.skipped.length) console.warn(`note: ${input}: skipped ${found.skipped.length} file(s) that are not .jsonl, .ndjson, .json or .txt: ${found.skipped.slice(0, 5).join(", ")}${found.skipped.length > 5 ? ", …" : ""}`);
    if (found.sources.length === 0) console.warn(`note: ${input}: no input files found`);
    sources.push(...found.sources);
    if (flags.labels !== undefined) {
      const labels = stringFlag(flags, "labels", "");
      if (!existsSync(labels)) throw new Error(`--labels file not found: ${labels}`);
      sets.push({ name: `labels ${labels}`, truths: readTruths(labels) });
    }
  } else {
    if (flags.labels !== undefined) throw new Error("--labels goes with --input; the built-in sample brings its own labels");
    const seed = intFlag(flags, "seed", 42, 0, 0xffffffff);
    const counts: Record<Family, number> = {
      A: intFlag(flags, "generate", 2000, 0, 1_000_000),
      B: intFlag(flags, "held-out", 2000, 0, 1_000_000),
      C: intFlag(flags, "fresh", 2000, 0, 1_000_000),
      D: intFlag(flags, "unseen", 2000, 0, 1_000_000),
    };
    for (const family of ALL_FAMILIES) {
      if (counts[family] === 0) continue;
      const truths = new Map<string, Truth>();
      sources.push({ name: `generated(family ${family}, n=${counts[family]}, seed=${seed})`, lines: generatedLines(family, counts[family], seed, truths) });
      sets.push({ name: FAMILY_SET_NAMES[family], truths });
    }
    if (!noFixtures) {
      for (const name of SAMPLE_FIXTURES) {
        const path = join(FIXTURES_DIR, name);
        if (existsSync(path)) sources.push({ ...fileSource(path), name: `fixtures/${name}` });
        else console.warn(`note: fixture ${path} not found, skipped`);
      }
      const labels = join(FIXTURES_DIR, FIXTURE_LABELS);
      if (existsSync(labels)) sets.push({ name: "adversarial fixtures", truths: readTruths(labels) });
    }
  }
  return { sources, sets };
}

/**
 * `run`: audits the input (see auditInput) and scores each labelled set. Writes verdicts.jsonl, dlq.jsonl,
 * interventions.jsonl and report.json to `--out`. Exits 1 when conservation (I1) breaks.
 */
async function run(flags: ParsedArgs["flags"]): Promise<number> {
  const threads = intFlag(flags, "threads", 1, 1, MAX_THREADS);
  const concurrency = intFlag(flags, "concurrency", defaultConcurrency(threads), 1, 1024);
  const out = stringFlag(flags, "out", "out");
  const { sources, sets } = auditInput(flags);
  const llm = switchFlag(flags, "no-llm") ? null : llmConfigFromEnv();
  if (llm && threads > 1) throw new Error("--threads above 1 audits without tier 2 (the judge runs in-process); add --no-llm, or unset GROQ_API_KEY");
  const tier2 = describeLlm(llm);
  let audit: PipelineOptions["audit"];
  let pool: AuditThreadPool | null = null;
  if (llm) {
    const judge = createGroqJudge(llm);
    audit = (call, input) => auditCallAsync(call, { judge, maxEscalations: llm.maxEscalationsPerCall, input });
  } else if (threads > 1) {
    const threadPool = new AuditThreadPool({ threads });
    pool = threadPool;
    audit = (call, input) => threadPool.audit(call, input);
  }
  let result: Awaited<ReturnType<typeof runPipeline>>;
  try {
    result = await runPipeline(sources, { concurrency, audit });
  } finally {
    await pool?.close();
  }
  // Scoring happens here, after the audit: labels never reach the auditor (I7).
  const evaluation = sets.map((set) => evaluateSet(set, result.verdicts));
  const report = buildReport(result, { sources: sources.map((s) => s.name), concurrency, threads, tier2, evaluation });
  mkdirSync(out, { recursive: true });
  writeFileSync(join(out, "verdicts.jsonl"), jsonl(result.verdicts));
  writeFileSync(join(out, "dlq.jsonl"), jsonl(result.dlq));
  writeFileSync(join(out, "interventions.jsonl"), jsonl(result.interventions));
  writeFileSync(join(out, "report.json"), JSON.stringify(report, null, 2) + "\n");
  console.log(formatSummary(report));
  if (evaluation.length) {
    console.log("Accuracy against ground truth (call level; caught = the call FAILs on that policy; 95% Wilson intervals)");
    for (const e of evaluation) console.log(formatEvaluation(e));
  }
  console.log(`  wrote ${["report.json", "verdicts.jsonl", "dlq.jsonl", "interventions.jsonl"].map((f) => join(out, f)).join(", ")}`);
  return result.conservation.ok ? 0 : 1;
}

/**
 * The LLM sample is meant to be spread out under the limiter, not cut short by it: past the first minute's
 * token budget, every request waits for the window to slide, which is longer than run's default 30 s cap.
 * So unless LLM_MAX_WAIT_MS is set, the sample may wait up to 2 minutes per request.
 */
function benchLlmConfig() {
  const config = llmConfigFromEnv();
  if (config && process.env.LLM_MAX_WAIT_MS === undefined) config.limits.maxWaitMs = 120_000;
  return config;
}

/** 1, 2, 4, 8, without counts above the machine's cores. */
function defaultThreadList(): string {
  return [1, 2, 4, 8].filter((t) => t === 1 || t <= availableParallelism()).join(",");
}

/** A comma-separated list of integers, each in [min, max]. */
function intListFlag(flags: ParsedArgs["flags"], name: string, fallback: string, min: number, max: number): number[] {
  const values = stringFlag(flags, name, fallback)
    .split(",")
    .map((x) => Number(x.trim()));
  if (values.some((v) => !Number.isInteger(v) || v < min || v > max)) {
    throw new Error(`--${name} must be a comma-separated list of integers from ${min} to ${max}`);
  }
  return values;
}

/** `bench`: see metrics/bench.ts. Writes bench.json to --out; exits 1 if I1 or I3 broke (in any part). */
async function bench(flags: ParsedArgs["flags"]): Promise<number> {
  const concurrencies = intListFlag(flags, "concurrency", "1,2,4,8,16", 1, 256);
  const out = stringFlag(flags, "out", join("out", "bench"));
  const llmSample = intFlag(flags, "llm-sample", 0, 0, 1000);
  const loadSeconds = intFlag(flags, "load-seconds", 10, 0, 600);
  const load = loadSeconds > 0 ? { multiples: intListFlag(flags, "load", "10,100,1000", 1, 100_000), seconds: loadSeconds, burstMultiple: intFlag(flags, "burst", 10_000, 0, 100_000) } : null;
  const report = await runBench(
    {
      calls: intFlag(flags, "calls", 100_000, 0, 1_000_000),
      seed: intFlag(flags, "seed", 42, 0, 0xffffffff),
      trials: intFlag(flags, "trials", 5, 0, 100),
      trialCalls: intFlag(flags, "trial-calls", 20_000, 1, 1_000_000),
      threads: intListFlag(flags, "threads", defaultThreadList(), 1, MAX_THREADS),
      sweepCalls: intFlag(flags, "sweep", 10_000, 0, 1_000_000),
      concurrencies,
      load,
      outDir: out,
      llmSample,
      llm: llmSample > 0 ? benchLlmConfig() : null,
    },
    (line) => console.log(line),
  );
  writeFileSync(join(out, "bench.json"), JSON.stringify(report, null, 2) + "\n");
  console.log(formatBench(report));
  console.log(`  wrote ${join(out, "bench.json")}`);
  const ok =
    (report.stress?.run.conservation.ok ?? true) &&
    (report.trials ? report.trials.conservationOk && report.trials.deterministic : true) &&
    (report.scaling ? report.scaling.deterministic && report.scaling.points.every((p) => p.conservationOk) : true) &&
    (report.sweep?.deterministic ?? true) &&
    (report.load?.ok ?? true) &&
    (report.loadThreads?.ok ?? true);
  return ok ? 0 : 1;
}

/** `serve`: see dashboard/server.ts. Keeps serving after the audit finishes, until Ctrl+C. */
async function serve(flags: ParsedArgs["flags"]): Promise<number> {
  const { sources, sets } = auditInput(flags);
  const dash = await startDashboard({
    sources,
    sets,
    port: intFlag(flags, "port", 8080, 0, 65_535),
    host: stringFlag(flags, "host", "127.0.0.1"),
    paceMs: intFlag(flags, "pace", 0, 0, 10_000),
    concurrency: intFlag(flags, "concurrency", 4, 1, 256),
  });
  console.log(`Dashboard: ${dash.url}  (Ctrl+C to stop)`);
  const stop = () => void dash.close();
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  const report = await dash.done;
  console.log(formatSummary(report));
  console.log(`Audit finished; the dashboard keeps serving on ${dash.url}`);
  return report.conservation.ok ? 0 : 1;
}

/** Entry point. Returns the process exit code so tests can call it directly. */
export async function main(argv: readonly string[]): Promise<number> {
  if (argv[0] === "help" || argv.includes("--help") || argv.includes("-h")) {
    console.log(USAGE);
    return 0;
  }
  const { command, flags } = parseArgs(argv);
  checkFlags(command, flags);
  if (command === "generate") return generate(flags);
  if (command === "run") return run(flags);
  if (command === "bench") return bench(flags);
  return serve(flags);
}

const invokedDirectly = process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
if (invokedDirectly) {
  // Set the exit code rather than calling process.exit(): exit() can cut off output still buffered for a pipe,
  // which is how `docker run` (without -t) and CI capture stdout.
  main(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (err: unknown) => {
      console.error(err instanceof Error ? err.message : err);
      process.exitCode = 2;
    },
  );
}
