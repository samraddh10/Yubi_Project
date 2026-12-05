import { readFileSync } from "node:fs";
import { generateCalls } from "../../src/generator/generate.ts";
import type { Source } from "../../src/pipeline/ingest.ts";
import { CallSchema, type Call } from "../../src/types.ts";

/** Shared test data: the hand-written fixtures and small generated sets. Not a test file itself. */

/** Every line of a fixture file, blank lines included. */
export function fixtureLines(name: string): string[] {
  const text = readFileSync(new URL(`../fixtures/${name}`, import.meta.url), "utf8");
  return text.endsWith("\n") ? text.slice(0, -1).split("\n") : text.split("\n");
}

export function adversarialCalls(): Call[] {
  return fixtureLines("adversarial.jsonl")
    .filter((l) => l.trim() !== "")
    .map((l) => CallSchema.parse(JSON.parse(l)));
}

export function generated(n: number, seed: number): Call[] {
  return Array.from(generateCalls({ n, seed, family: "A" }), (g) => g.call);
}

export function source(name: string, lines: readonly string[]): Source {
  return { name, lines };
}

/** The sample run's input: generated calls, then the adversarial and malformed fixtures. */
export function sampleSources(n: number, seed = 42): Source[] {
  return [
    source("generated", generated(n, seed).map((c) => JSON.stringify(c))),
    source("adversarial", fixtureLines("adversarial.jsonl")),
    source("malformed", fixtureLines("malformed.jsonl")),
  ];
}

/** The JSONL records in tests/fixtures/foreign/: calls in other formats, then the ones the adapter refuses. */
export function foreignLines(): string[] {
  return [...fixtureLines("foreign/calls.jsonl"), ...fixtureLines("foreign/refused.jsonl")].filter((l) => l.trim() !== "");
}

/** Non-blank lines across sources: what the ledger should count as ingested. Sources must hold arrays. */
export function countRecords(sources: readonly Source[]): number {
  return sources.reduce((sum, s) => sum + (s.lines as string[]).filter((l) => l.trim() !== "").length, 0);
}
