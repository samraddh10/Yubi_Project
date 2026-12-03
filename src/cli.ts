import { pathToFileURL } from "node:url";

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

/** Entry point. Returns the process exit code so tests can call it directly. */
export async function main(argv: readonly string[]): Promise<number> {
  const { command } = parseArgs(argv);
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
