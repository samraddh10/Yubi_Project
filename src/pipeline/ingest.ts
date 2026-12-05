import { createReadStream, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, extname, join } from "node:path";
import type { z } from "zod";
import { CallSchema, type Call } from "../types.ts";
import { adaptRecord, isDocumentedFormat, type InputInfo } from "./adapter.ts";

/**
 * Ingest: one JSONL line in, one validated call or one DLQ reason out. Nothing here throws on bad input,
 * so a malformed record can never stop a run (invariant I8).
 */

/** The largest line read as a call: 1,000 turns of 5,000 characters, plus room for the JSON around them. */
export const MAX_LINE_CHARS = 8 * 1024 * 1024;

/** The largest .json or .txt file read whole. A .txt file holds one call, so it is held to MAX_LINE_CHARS. */
export const MAX_FILE_BYTES = 256 * 1024 * 1024;

export type DlqReason = "line_too_long" | "file_too_large" | "invalid_json" | "schema" | "conflict" | "audit_error";

/** `input` is set when the adapter mapped the record from another format (see adapter.ts). */
export type ParseResult =
  | { ok: true; call: Call; input?: InputInfo }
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
  return parseValue(value);
}

/**
 * Validates one parsed record.
 * - A valid call is used as it is: the adapter never runs on it.
 * - A record with the full documented header is in the documented format, so it is judged strictly, as before:
 *   a wrong value in it (an unknown speaker, a bad time zone, a turn-number gap) sends it to the DLQ.
 * - Any other object goes through the adapter, then the same strict validation. What the adapter cannot map goes to
 *   the DLQ with a detail that starts with "adapter".
 */
export function parseValue(value: unknown): ParseResult {
  const parsed = CallSchema.safeParse(value);
  if (parsed.success) return { ok: true, call: parsed.data };
  if (typeof value !== "object" || value === null || Array.isArray(value) || isDocumentedFormat(value)) {
    return { ok: false, reason: "schema", detail: describeIssues(parsed.error), callId: callIdOf(value) };
  }
  const adapted = adaptRecord(value);
  if (!adapted.ok) return { ok: false, reason: "schema", detail: `adapter: ${adapted.detail}`, callId: adapted.callId };
  const again = CallSchema.safeParse(adapted.record);
  if (!again.success) {
    return { ok: false, reason: "schema", detail: `adapter (${adapted.info.format}): ${describeIssues(again.error)}`, callId: callIdOf(adapted.record) };
  }
  return { ok: true, call: again.data, input: adapted.info };
}

/** A line too long to be a call. The reader keeps only its length, never its text. */
export class OversizedLine {
  constructor(
    readonly length: number,
    readonly limit: number,
  ) {}
}

/** A record a source has already parsed: an element of a .json file, or a .txt transcript. */
export class ParsedRecord {
  constructor(readonly value: unknown) {}
}

/** A record a source could not read at all, e.g. a .json file that is not JSON. It goes to the DLQ as it is. */
export class BadRecord {
  constructor(
    readonly reason: DlqReason,
    readonly detail: string,
  ) {}
}

export type SourceItem = string | OversizedLine | ParsedRecord | BadRecord;

/**
 * A named stream of records: JSONL lines (a file, stdin, or lines built in memory), or records a .json or .txt
 * reader has already parsed. The pipeline numbers them 1, 2, … as "lines" in DLQ entries.
 */
export interface Source {
  name: string;
  lines: Iterable<SourceItem> | AsyncIterable<SourceItem>;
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

/** File types `--input` reads. Anything else given as a file is read as JSONL, as before. */
const JSON_EXT = new Set([".json"]);
const TEXT_EXT = new Set([".txt"]);
const JSONL_EXT = new Set([".jsonl", ".ndjson"]);

/** Wrapper keys under which a .json file may hold its list of calls: {"calls": [...]}. */
const LIST_KEYS = new Set(["calls", "data", "records", "items", "conversations", "transcripts"]);

/**
 * A .json file read whole: a list of calls, one call, or one object whose only key holds the list ({"calls": [...]}).
 * Each element is one record, numbered from 1. A file that is not JSON is one invalid_json record.
 */
export function jsonFileSource(path: string, maxBytes = MAX_FILE_BYTES): Source {
  return { name: path, lines: jsonFileRecords(path, maxBytes) };
}

function* jsonFileRecords(path: string, maxBytes: number): Generator<SourceItem> {
  const size = statSync(path).size;
  if (size > maxBytes) {
    yield new BadRecord("file_too_large", `${size} bytes (limit ${maxBytes})`);
    return;
  }
  let value: unknown;
  try {
    value = JSON.parse(readFileSync(path, "utf8").replace(/^\uFEFF/, ""));
  } catch (err) {
    yield new BadRecord("invalid_json", err instanceof Error ? err.message : String(err));
    return;
  }
  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    const keys = Object.keys(value);
    const only = keys.length === 1 ? (value as Record<string, unknown>)[keys[0]!] : undefined;
    if (Array.isArray(only) && LIST_KEYS.has(keys[0]!.toLowerCase())) value = only;
  }
  if (!Array.isArray(value)) {
    yield new ParsedRecord(value);
    return;
  }
  for (const item of value) yield new ParsedRecord(item);
}

/**
 * A .txt file holds one plain-text transcript ("Agent: …" / "Customer: …" lines). Its call id is the file name
 * without the extension, unless a "Call ID:" line at the top gives one.
 */
export function textFileSource(path: string, maxChars = MAX_LINE_CHARS): Source {
  return { name: path, lines: textFileRecords(path, maxChars) };
}

function* textFileRecords(path: string, maxChars: number): Generator<SourceItem> {
  const size = statSync(path).size;
  if (size > maxChars) {
    yield new BadRecord("file_too_large", `${size} bytes (limit ${maxChars})`);
    return;
  }
  const text = readFileSync(path, "utf8");
  yield new ParsedRecord({ transcript: text, metadata: { callId: basename(path, extname(path)) } });
}

/** The source for one input file, by its extension: .json, .txt, or JSONL for anything else (and "-", stdin). */
export function sourceFor(path: string): Source {
  const ext = extname(path).toLowerCase();
  if (JSON_EXT.has(ext)) return jsonFileSource(path);
  if (TEXT_EXT.has(ext)) return textFileSource(path);
  return fileSource(path);
}

/**
 * The sources for `--input`: one file, or every .jsonl, .ndjson, .json and .txt file in a directory (not its
 * subdirectories), in name order. `skipped` lists the directory's other files, so the CLI can say it left them out.
 */
export function inputSources(path: string): { sources: Source[]; skipped: string[] } {
  if (path === "-" || !statSync(path).isDirectory()) return { sources: [sourceFor(path)], skipped: [] };
  const sources: Source[] = [];
  const skipped: string[] = [];
  const entries = readdirSync(path, { withFileTypes: true })
    .filter((e) => e.isFile())
    .map((e) => e.name)
    .sort();
  for (const name of entries) {
    const ext = extname(name).toLowerCase();
    if (JSON_EXT.has(ext) || TEXT_EXT.has(ext) || JSONL_EXT.has(ext)) sources.push(sourceFor(join(path, name)));
    else skipped.push(name);
  }
  return { sources, skipped };
}
