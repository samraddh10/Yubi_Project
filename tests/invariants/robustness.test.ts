import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { auditCall, runPipeline } from "../../src/pipeline/auditor.ts";
import { evidenceProblem } from "../../src/tiers/evidence.ts";
import { CAMPAIGNS, VerdictSchema, type Call, type Turn } from "../../src/types.ts";
import { adversarialCalls, countRecords, fixtureLines, source } from "../support/data.ts";

/**
 * I8 Robustness: no input crashes a run. Arbitrary text, arbitrary JSON, and valid calls mutated at random
 * either get a schema-valid verdict or go to the DLQ with a reason, and the ledger still balances.
 * Valid calls with any Unicode in them are audited without error.
 */

const KNOWN_REASONS = new Set(["line_too_long", "invalid_json", "schema", "conflict", "audit_error"]);

async function expectSurvives(lines: string[]): Promise<void> {
  const sources = [source("fuzz", lines)];
  const r = await runPipeline(sources, { concurrency: 3 });
  expect(r.conservation.ok).toBe(true);
  expect(r.conservation.ingested).toBe(countRecords(sources));
  for (const d of r.dlq) {
    expect(KNOWN_REASONS.has(d.reason)).toBe(true);
    expect(d.reason).not.toBe("audit_error");
    expect(d.detail.length).toBeGreaterThan(0);
  }
  for (const v of r.verdicts) VerdictSchema.parse(v);
}

const base = adversarialCalls();

/** Replaces or deletes the value at a random path inside a call. */
function mutate(value: unknown, path: number[], replacement: unknown, del: boolean): unknown {
  if (Array.isArray(value)) {
    if (value.length === 0 || path.length === 0) return del ? [] : replacement;
    const k = path[0]! % value.length;
    const copy = [...value];
    if (del && path.length === 1) copy.splice(k, 1);
    else copy[k] = mutate(copy[k], path.slice(1), replacement, del);
    return copy;
  }
  if (value !== null && typeof value === "object") {
    const keys = Object.keys(value);
    if (keys.length === 0 || path.length === 0) return del ? {} : replacement;
    const key = keys[path[0]! % keys.length]!;
    const copy: Record<string, unknown> = { ...(value as Record<string, unknown>) };
    if (del && path.length === 1) delete copy[key];
    else copy[key] = mutate(copy[key], path.slice(1), replacement, del);
    return copy;
  }
  return replacement;
}

const mutant: fc.Arbitrary<string> = fc
  .record({
    call: fc.constantFrom(...base),
    path: fc.array(fc.nat(), { minLength: 1, maxLength: 4 }),
    replacement: fc.oneof(fc.jsonValue(), fc.string(), fc.integer(), fc.constant(null), fc.constant(-1), fc.constant("")),
    del: fc.boolean(),
    cut: fc.option(fc.nat(), { nil: undefined }),
  })
  .map(({ call, path, replacement, del, cut }) => {
    const line = JSON.stringify(mutate(call, path, replacement, del));
    return cut === undefined ? line : line.slice(0, cut % (line.length + 1));
  });

describe("I8 robustness", () => {
  it("survives arbitrary text, including any Unicode (property)", async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(fc.string({ unit: "binary", maxLength: 200 }), { maxLength: 20 }), async (lines) => {
        await expectSurvives(lines.map((l) => l.replace(/[\r\n]/g, " ")));
      }),
      { numRuns: 200 },
    );
  });

  it("survives arbitrary JSON values (property)", async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(fc.jsonValue(), { maxLength: 20 }), async (values) => {
        await expectSurvives(values.map((v) => JSON.stringify(v) ?? "null"));
      }),
      { numRuns: 200 },
    );
  });

  it("survives valid calls mutated at random: deleted fields, wrong types, cut-off lines (property)", async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(mutant, { minLength: 1, maxLength: 15 }), async (lines) => {
        await expectSurvives(lines);
      }),
      { numRuns: 300 },
    );
  });

  // Valid calls whose text is anything at all: emoji, right-to-left scripts, lone surrogates, control characters.
  const turn = fc.oneof(
    fc.record({ speaker: fc.constantFrom("agent" as const, "customer" as const), text: fc.string({ unit: "binary", maxLength: 300 }) }),
    fc.record({ speaker: fc.constant("system" as const), name: fc.constantFrom("verify_identity", "lookup", "x"), result: fc.constantFrom("success", "failure", "?") }),
  );
  const validCall: fc.Arbitrary<Call> = fc
    .record({
      turns: fc.array(turn, { minLength: 1, maxLength: 20 }),
      campaign: fc.constantFrom(...CAMPAIGNS),
      hour: fc.integer({ min: 0, max: 23 }),
      tz: fc.constantFrom("Asia/Kolkata", "America/St_Johns", "Pacific/Chatham", "UTC"),
    })
    .map(({ turns, campaign, hour, tz }) => ({
      callId: "fuzz",
      startedAt: `2026-11-18T${String(hour).padStart(2, "0")}:15:00+05:30`,
      customerTimezone: tz,
      campaign,
      endedBy: "system" as const,
      turns: turns.map((t, i): Turn =>
        t.speaker === "system"
          ? { i, speaker: "system", event: "tool_result", name: t.name, result: t.result }
          : { i, speaker: t.speaker, text: t.text, tStartMs: i * 1000, tEndMs: i * 1000 + 500 },
      ),
    }));

  it("audits any valid call without error, with sound evidence (property)", () => {
    fc.assert(
      fc.property(validCall, (call) => {
        const { verdict } = auditCall(call);
        VerdictSchema.parse(verdict);
        for (const f of verdict.findings) expect(evidenceProblem(call, f)).toBeNull();
      }),
      { numRuns: 500 },
    );
  });

  it("handles the hand-written malformed records, and none of them pollutes Object.prototype", async () => {
    await expectSurvives(fixtureLines("malformed.jsonl"));
    expect((Object.prototype as Record<string, unknown>).polluted).toBeUndefined();
  });

  it("handles the largest valid call: 1,000 turns of 5,000 characters", () => {
    const text = "Please hold on while I check. ".repeat(166).slice(0, 5000);
    const call: Call = {
      ...base[0]!,
      turns: Array.from({ length: 1000 }, (_, i): Turn => ({ i, speaker: i % 2 ? "customer" : "agent", text, tStartMs: i, tEndMs: i })),
    };
    expect(auditCall(call).verdict.callId).toBe(call.callId);
  });
});
