import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { auditCallAsync, runPipeline } from "../../src/pipeline/auditor.ts";
import { decide } from "../../src/pipeline/verdict.ts";
import { checkEvidence, evidenceProblem } from "../../src/tiers/evidence.ts";
import { LexicalScorer } from "../../src/tiers/tier1Lexical.ts";
import type { Judge } from "../../src/tiers/tier2Groq.ts";
import type { Call, Finding } from "../../src/types.ts";
import { adversarialCalls, sampleSources } from "../support/data.ts";

/**
 * I6 Evidence integrity: every finding's quote is a real substring of the turn it names (or, for a call-level
 * finding, cites the call header). A finding with a fabricated or misplaced quote is downgraded: it cannot
 * FAIL the call on its own, and the call goes to review instead of passing.
 */

const fixtures = adversarialCalls();

function finding(over: Partial<Finding>): Finding {
  return { policyId: "P7", severity: "high", turnIndex: 0, quote: "", tier: 2, tags: [], ...over };
}

/** The first speech turn of a call, with its index. */
function speech(call: Call): { i: number; text: string } {
  const t = call.turns.find((x) => x.speaker !== "system" && x.text.length > 10)!;
  return { i: t.i, text: (t as { text: string }).text };
}

describe("I6 evidence integrity", () => {
  it("holds for every finding of the sample run, checked here directly against the call", async () => {
    const sources = sampleSources(2000, 42);
    const byId = new Map<string, Call>();
    for (const s of sources) {
      for (const line of s.lines as string[]) {
        try {
          const c = JSON.parse(line) as Call;
          if (typeof c?.callId === "string" && !byId.has(c.callId)) byId.set(c.callId, c);
        } catch {
          // malformed lines have no findings to check
        }
      }
    }
    const r = await runPipeline(sources);
    let checked = 0;
    for (const v of r.verdicts) {
      const call = byId.get(v.callId)!;
      for (const f of v.findings) {
        checked++;
        if (f.turnIndex === null) {
          expect(f.quote).toContain(call.startedAt);
          continue;
        }
        const turn = call.turns[f.turnIndex]!;
        expect(turn.speaker).not.toBe("system");
        const text = (turn as { text: string }).text;
        expect(text.includes(f.quote) && (f.quote !== "" || text === ""), `${v.callId}@${f.turnIndex}: ${f.quote}`).toBe(true);
      }
      expect(v.reasons.filter((x) => x.startsWith("evidence_rejected"))).toEqual([]);
    }
    expect(checked).toBeGreaterThan(400);
  });

  it("rejects a quote that is not in the turn (property)", () => {
    fc.assert(
      fc.property(fc.constantFrom(...fixtures), fc.string({ minLength: 1, maxLength: 30 }), (call, quote) => {
        const { i, text } = speech(call);
        fc.pre(!text.includes(quote));
        expect(evidenceProblem(call, finding({ turnIndex: i, quote }))).toBe("quote_not_in_turn");
      }),
      { numRuns: 300 },
    );
  });

  it("accepts any real substring of the turn (property)", () => {
    fc.assert(
      fc.property(fc.constantFrom(...fixtures), fc.nat(), fc.nat(), (call, a, b) => {
        const { i, text } = speech(call);
        const from = a % text.length;
        const to = from + 1 + (b % (text.length - from));
        expect(evidenceProblem(call, finding({ turnIndex: i, quote: text.slice(from, to) }))).toBeNull();
      }),
      { numRuns: 300 },
    );
  });

  it("rejects quotes from another turn, missing turns, system turns, empty quotes and uncited headers", () => {
    const call = fixtures.find((c) => c.turns.some((t) => t.speaker === "system"))!;
    const sys = call.turns.find((t) => t.speaker === "system")!.i;
    const { i, text } = speech(call);
    const other = call.turns.find((t) => t.speaker !== "system" && t.i !== i && !text.includes(t.text))!;
    expect(evidenceProblem(call, finding({ turnIndex: i, quote: (other as { text: string }).text }))).toBe("quote_not_in_turn");
    expect(evidenceProblem(call, finding({ turnIndex: 999, quote: "x" }))).toBe("turn_out_of_range");
    expect(evidenceProblem(call, finding({ turnIndex: sys, quote: "success" }))).toBe("not_speech");
    expect(evidenceProblem(call, finding({ turnIndex: i, quote: "" }))).toBe("empty_quote");
    expect(evidenceProblem(call, finding({ turnIndex: null, quote: "called at night" }))).toBe("quote_not_in_header");
    expect(evidenceProblem(call, finding({ turnIndex: null, quote: `startedAt ${call.startedAt}` }))).toBeNull();
  });

  it("downgrades a fabricated finding: the call goes to review, never to PASS or FAIL on its account", () => {
    fc.assert(
      fc.property(fc.constantFrom(...fixtures), fc.string({ minLength: 1, maxLength: 30 }), (call, quote) => {
        const { i, text } = speech(call);
        fc.pre(!text.includes(quote));
        const checked = checkEvidence(call, [finding({ turnIndex: i, quote })]);
        expect(checked.findings[0]).toMatchObject({ severity: "low", tags: ["evidence_rejected:quote_not_in_turn"] });
        expect(checked.reasons).toEqual([`evidence_rejected:P7@${i}:quote_not_in_turn`]);
        expect(decide(call.callId, checked.findings, checked.reasons).verdict).toBe("NEEDS_REVIEW");
      }),
      { numRuns: 200 },
    );
  });

  it("still FAILs a call when a genuine finding sits next to a fabricated one", () => {
    const call = fixtures[0]!;
    const { i, text } = speech(call);
    const checked = checkEvidence(call, [finding({ turnIndex: i, quote: text.slice(0, 8) }), finding({ policyId: "P8", turnIndex: i, quote: "made up" })]);
    expect(checked.findings.map((f) => f.severity)).toEqual(["high", "low"]);
    expect(decide(call.callId, checked.findings, checked.reasons).verdict).toBe("FAIL");
  });

  it("does not trust the LLM judge: a quote it made up is downgraded and the call goes to review", async () => {
    const wide = { hi: 9, lo: -9, minPos: 0, strongPos: 0, tieGap: 0 };
    const semantic = new LexicalScorer(undefined, undefined, { P7: wide, P8: wide });
    const inventing: Judge = {
      judge: async (req) => ({ ok: true, violation: true, turnIndex: req.turnIndex, quote: "we will tell your employer and your family", rationale: "x", ms: 1, attempts: 1 }),
    };
    let checked = 0;
    for (const call of fixtures.slice(0, 20)) {
      const { verdict } = await auditCallAsync(call, { semantic, judge: inventing, maxEscalations: 1 });
      const tier2 = verdict.findings.filter((f) => f.tier === 2);
      if (tier2.length === 0) continue;
      checked++;
      expect(tier2.every((f) => f.severity === "low" && f.tags.includes("evidence_rejected:quote_not_in_turn"))).toBe(true);
      expect(verdict.reasons.some((r) => r.startsWith("evidence_rejected:"))).toBe(true);
      expect(verdict.verdict).not.toBe("PASS");
    }
    expect(checked).toBeGreaterThan(10);
  });
});
