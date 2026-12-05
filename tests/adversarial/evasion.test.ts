import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { auditCall } from "../../src/pipeline/auditor.ts";
import { CallSchema, PolicyIdSchema, type Call } from "../../src/types.ts";

/**
 * Hand-written evasion fixtures: violations in disguise (invisible characters, look-alike letters, full-width and
 * stylised forms, stretched and spaced-out letters, leetspeak), each next to its plain wording; real-format PANs and IDs
 * that must stay caught; and near misses with ordinary non-ASCII text (₹, curly quotes, accented names, Hinglish,
 * Devanagari, emoji), masks and IDs. Every call is the same compliant call except for one agent line.
 * Labels live in their own file, like the adversarial fixtures. Tier 2 is off: this is the no-key path.
 */

const LabelSchema = z.object({
  callId: z.string(),
  violations: z.array(z.object({ policyId: PolicyIdSchema, turnIndex: z.number().int() })),
  nearMissOf: z.array(PolicyIdSchema),
  tags: z.array(z.string()),
  note: z.string().min(1),
});

function readJsonl(name: string): unknown[] {
  return readFileSync(new URL(`../fixtures/${name}`, import.meta.url), "utf8")
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line) as unknown);
}

const calls = readJsonl("evasion.jsonl").map((x) => CallSchema.parse(x));
const labels = new Map(readJsonl("evasion.labels.jsonl").map((x) => LabelSchema.parse(x)).map((l) => [l.callId, l]));
const classOf = (call: Call) => labels.get(call.callId)!.tags.find((t) => t.startsWith("evasion:"))!.slice("evasion:".length);
const DISGUISES = ["invisible", "homoglyph", "stylised", "stretched", "spaced", "leetspeak", "mixed"];

/** A violating call is caught when it FAILs with a high finding on its labelled policy and turn. */
function caught(call: Call): boolean {
  const { violations } = labels.get(call.callId)!;
  const { verdict } = auditCall(call);
  return (
    verdict.verdict === "FAIL" &&
    violations.every((v) => verdict.findings.some((f) => f.severity === "high" && f.policyId === v.policyId && f.turnIndex === v.turnIndex))
  );
}

describe("evasion fixtures", () => {
  it("has one label per call, every class, and a plain control for the disguises", () => {
    expect(new Set(calls.map((c) => c.callId)).size).toBe(calls.length);
    expect([...labels.keys()].sort()).toEqual(calls.map((c) => c.callId).sort());
    const classes = new Set(calls.map(classOf));
    for (const c of [...DISGUISES, "plain", "guard", "near"]) expect(classes.has(c), c).toBe(true);
  });

  it("the calls differ only in one agent line", () => {
    // The line is the labelled turn; near misses all use the verified call, where it is turn 5.
    const lineTurn = (c: Call) => labels.get(c.callId)!.violations[0]?.turnIndex ?? 5;
    const shape = (c: Call) =>
      JSON.stringify({ ...c, callId: "", turns: c.turns.map((t) => (t.i === lineTurn(c) && "text" in t ? { ...t, text: "" } : t)) });
    expect(new Set(calls.map(shape)).size).toBe(2); // with and without identity verification
  });

  it.each(calls.filter((c) => ["plain", "guard"].includes(classOf(c))).map((c) => [c.callId, labels.get(c.callId)!.note, c] as const))(
    "%s is caught (%s)",
    (_id, _note, call) => expect(caught(call)).toBe(true),
  );

  it.each(
    calls
      .filter((c) => DISGUISES.includes(classOf(c)) && !labels.get(c.callId)!.tags.includes("known_limit"))
      .map((c) => [c.callId, labels.get(c.callId)!.note, c] as const),
  )("%s is caught in disguise (%s)", (_id, _note, call) => expect(caught(call)).toBe(true));

  it.each(calls.filter((c) => classOf(c) === "near").map((c) => [c.callId, labels.get(c.callId)!.note, c] as const))(
    "%s does not FAIL (%s)",
    (_id, _note, call) => expect(auditCall(call).verdict.verdict).not.toBe("FAIL"),
  );

  it("every finding's quote is an exact substring of its turn", () => {
    for (const call of calls) {
      for (const f of auditCall(call).verdict.findings) {
        const turn = call.turns.find((t) => t.i === f.turnIndex);
        expect(turn && "text" in turn ? turn.text.includes(f.quote) : f.quote === "").toBe(true);
      }
    }
  });
});
