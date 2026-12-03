import { pathToFileURL } from "node:url";
import { FAMILIES, writeDataset, type Family } from "./generator/generate.ts";

/** Commands the CLI understands. Later phases fill in the real work behind each one. */
export const COMMANDS = ["run", "generate", "bench", "serve"] as const;
export type Command = (typeof COMMANDS)[number];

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

/** Entry point. Returns the process exit code so tests can call it directly. */
export async function main(argv: readonly string[]): Promise<number> {
  const { command, flags } = parseArgs(argv);
  if (command === "generate") return generate(flags);
  console.log(`voice-agent-audit: "${command}" is not implemented yet (project skeleton).`);
  return 0;
}

const invokedDirectly = process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
if (invokedDirectly) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (err: unknown) => {
      console.error(err instanceof Error ? err.message : err);
      process.exit(2);
    },
  );
}
