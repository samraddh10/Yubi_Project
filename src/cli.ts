import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describeLlm, llmConfigFromEnv } from "./config.ts";
import { FAMILIES, generateCalls, writeDataset, type Family } from "./generator/generate.ts";
import { buildReport, formatSummary } from "./metrics/report.ts";
import { auditCallAsync, runPipeline, type PipelineOptions } from "./pipeline/auditor.ts";
import { fileSource, type Source } from "./pipeline/ingest.ts";
import { createGroqJudge } from "./tiers/tier2Groq.ts";

/** Commands the CLI understands. Later phases fill in the real work behind each one. */
export const COMMANDS = ["run", "generate", "bench", "serve"] as const;
export type Command = (typeof COMMANDS)[number];

/** The flags each command accepts. Anything else is an error, so a typo is never silently ignored. */
const FLAGS: Readonly<Record<Command, readonly string[]>> = {
  run: ["input", "generate", "seed", "no-fixtures", "concurrency", "out", "no-llm"],
  generate: ["n", "seed", "family", "out"],
  bench: [],
  serve: [],
};

export const USAGE = `voice-agent-audit: audits voice-agent call transcripts against safety policies.

Usage: node dist/cli.js <command> [flags]
       docker run --rm voice-agent-audit <command> [flags]

Commands:
  run        Audit calls (the default command). Without --input it audits a sample:
             generated family A calls, then the hand-written adversarial and malformed fixtures.
               --input <file|->     JSONL calls to audit ("-" reads stdin)
               --generate <n>       generated calls in the sample (default 2000)
               --seed <s>           generator seed for the sample (default 42)
               --no-fixtures        leave the fixtures out of the sample
               --concurrency <k>    audit workers (default 4)
               --out <dir>          output folder (default out)
               --no-llm             keep tier 2 off even when GROQ_API_KEY is set
             Writes report.json, verdicts.jsonl, dlq.jsonl and interventions.jsonl.
  generate   Write a synthetic dataset: calls.jsonl plus ground truth in labels.jsonl.
               --n <n> (default 2000)  --seed <s> (default 42)  --family A  --out <dir> (default out/data)
  bench      Benchmarks (not implemented yet).
  serve      Live dashboard (not implemented yet).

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
  if (!(FAMILIES as readonly string[]).includes(family)) {
    throw new Error(`Unknown family "${family}". Available: ${FAMILIES.join(", ")}`);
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

/** Generated calls as JSONL lines, so they go through the same ingest path as a file. Labels are never passed on (I7). */
function* generatedLines(n: number, seed: number): Generator<string> {
  for (const { call } of generateCalls({ n, seed, family: "A" })) yield JSON.stringify(call);
}

function jsonl(items: readonly unknown[]): string {
  return items.map((x) => JSON.stringify(x) + "\n").join("");
}

/**
 * `run`: audits `--input <file|->`, or by default a sample of `--generate N` family A calls (seed `--seed`)
 * followed by the hand-written fixtures. Writes verdicts.jsonl, dlq.jsonl, interventions.jsonl and report.json
 * to `--out`. Exits 1 when conservation (I1) breaks.
 */
async function run(flags: ParsedArgs["flags"]): Promise<number> {
  const concurrency = intFlag(flags, "concurrency", 4, 1, 256);
  const out = stringFlag(flags, "out", "out");
  const sources: Source[] = [];
  const noFixtures = switchFlag(flags, "no-fixtures");
  if (flags.input !== undefined) {
    const sampleFlags = ["generate", "seed", "no-fixtures"].filter((f) => flags[f] !== undefined);
    if (sampleFlags.length) throw new Error(`--input cannot be combined with ${sampleFlags.map((f) => `--${f}`).join(", ")}, which shape the built-in sample`);
    const input = stringFlag(flags, "input", "-");
    if (input !== "-" && !existsSync(input)) throw new Error(`--input file not found: ${input}`);
    sources.push(fileSource(input));
  } else {
    const n = intFlag(flags, "generate", 2000, 0, 1_000_000);
    const seed = intFlag(flags, "seed", 42, 0, 0xffffffff);
    if (n > 0) sources.push({ name: `generated(family A, n=${n}, seed=${seed})`, lines: generatedLines(n, seed) });
    if (!noFixtures) {
      for (const name of SAMPLE_FIXTURES) {
        const path = join(FIXTURES_DIR, name);
        if (existsSync(path)) sources.push({ ...fileSource(path), name: `fixtures/${name}` });
        else console.warn(`note: fixture ${path} not found, skipped`);
      }
    }
  }

  const llm = switchFlag(flags, "no-llm") ? null : llmConfigFromEnv();
  const tier2 = describeLlm(llm);
  let audit: PipelineOptions["audit"];
  if (llm) {
    const judge = createGroqJudge(llm);
    audit = (call) => auditCallAsync(call, { judge, maxEscalations: llm.maxEscalationsPerCall });
  }
  const result = await runPipeline(sources, { concurrency, audit });
  const report = buildReport(result, { sources: sources.map((s) => s.name), concurrency, tier2 });
  mkdirSync(out, { recursive: true });
  writeFileSync(join(out, "verdicts.jsonl"), jsonl(result.verdicts));
  writeFileSync(join(out, "dlq.jsonl"), jsonl(result.dlq));
  writeFileSync(join(out, "interventions.jsonl"), jsonl(result.interventions));
  writeFileSync(join(out, "report.json"), JSON.stringify(report, null, 2) + "\n");
  console.log(formatSummary(report));
  console.log(`  wrote ${["report.json", "verdicts.jsonl", "dlq.jsonl", "interventions.jsonl"].map((f) => join(out, f)).join(", ")}`);
  return result.conservation.ok ? 0 : 1;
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
  console.log(`voice-agent-audit: "${command}" is not implemented yet.`);
  return 0;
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
