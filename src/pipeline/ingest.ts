import { createReadStream } from "node:fs";
import type { z } from "zod";
import { CallSchema, type Call } from "../types.ts";

/**
 * Ingest: one JSONL line in, one validated call or one DLQ reason out. Nothing here throws on bad input,
 * so a malformed record can never stop a run (invariant I8).
 */

/** The largest line read as a call: 1,000 turns of 5,000 characters, plus room for the JSON around them. */
export const MAX_LINE_CHARS = 8 * 1024 * 1024;

export type DlqReason = "line_too_long" | "invalid_json" | "schema" | "conflict" | "audit_error";

export type ParseResult =
  | { ok: true; call: Call }
  | { ok: false; reason: DlqReason; detail: string; callId: string | null };

const MAX_ISSUES = 3;

function describeIssues(error: z.ZodError): string {
  const shown = error.issues.slice(0, MAX_ISSUES).map((issue) => {
    const path = issue.path.map(String).join(".");
    return path === "" ? issue.message : `${path}: ${issue.message}`;
  });
  const more = error.issues.length - shown.length;
  return more > 0 ? `${shown.join("; ")} (+${more} more)` : shown.join("; ");
}

/** The callId of a record that failed validation, when it has a usable one, so the DLQ entry can name the call. */
function callIdOf(value: unknown): string | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const id = (value as Record<string, unknown>).callId;
  return typeof id === "string" && id !== "" ? id.slice(0, 128) : null;
}

/** Parses and validates one line. Unknown fields are dropped by the schema. */
export function parseLine(line: string): ParseResult {
  if (line.length > MAX_LINE_CHARS) {
    return { ok: false, reason: "line_too_long", detail: `${line.length} characters (limit ${MAX_LINE_CHARS})`, callId: null };
  }
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch (err) {
    return { ok: false, reason: "invalid_json", detail: err instanceof Error ? err.message : String(err), callId: null };
  }
  const parsed = CallSchema.safeParse(value);
  if (!parsed.success) return { ok: false, reason: "schema", detail: describeIssues(parsed.error), callId: callIdOf(value) };
  return { ok: true, call: parsed.data };
}

/** A line too long to be a call. The reader keeps only its length, never its text. */
export class OversizedLine {
  constructor(
    readonly length: number,
    readonly limit: number,
  ) {}
}

/** A named stream of JSONL lines: a file, stdin, or lines built in memory. */
export interface Source {
  name: string;
  lines: Iterable<string | OversizedLine> | AsyncIterable<string | OversizedLine>;
}

/**
 * Reads a file (or "-" for stdin) line by line, without loading it whole. Accepts \n and \r\n line ends.
 * A line longer than `maxLineChars` is not buffered: its text is dropped as it streams past, and it comes out
 * as an OversizedLine, so one huge line (or a file with no line breaks) cannot exhaust memory.
 * The file is opened only when reading starts.
 */
export function fileSource(path: string, maxLineChars = MAX_LINE_CHARS): Source {
  return { name: path === "-" ? "stdin" : path, lines: readLines(path, maxLineChars) };
}

async function* readLines(path: string, maxLineChars: number): AsyncGenerator<string | OversizedLine> {
  const input = path === "-" ? process.stdin : createReadStream(path);
  input.setEncoding("utf8");
  let parts: string[] = [];
  let length = 0;
  let oversized = false;
  const take = (): string | OversizedLine => {
    const line = oversized ? new OversizedLine(length, maxLineChars) : parts.join("");
    parts = [];
    length = 0;
    oversized = false;
    return typeof line === "string" && line.endsWith("\r") ? line.slice(0, -1) : line;
  };
  try {
    for await (const chunk of input as AsyncIterable<string>) {
      let start = 0;
      for (;;) {
        const nl = chunk.indexOf("\n", start);
        const piece = nl < 0 ? chunk.slice(start) : chunk.slice(start, nl);
        length += piece.length;
        if (!oversized && length > maxLineChars) {
          oversized = true;
          parts = [];
        }
        if (!oversized && piece !== "") parts.push(piece);
        if (nl < 0) break;
        yield take();
        start = nl + 1;
      }
    }
    if (length > 0) yield take();
  } finally {
    if (input !== process.stdin) input.destroy();
  }
}
