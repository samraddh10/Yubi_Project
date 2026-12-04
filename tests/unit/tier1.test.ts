import { describe, expect, it } from "vitest";
import { BACKGROUND, EXEMPLARS, SEMANTIC_POLICY_IDS } from "../../src/policies/exemplars.ts";
import { tokenize } from "../../src/normalize/text.ts";
import { DEFAULT_THRESHOLDS, LexicalScorer, defaultScorer, scoringUnits } from "../../src/tiers/tier1Lexical.ts";
import type { Turn } from "../../src/types.ts";
import { generated } from "../support/data.ts";
import { generateCalls } from "../../src/generator/generate.ts";

function agent(text: string, i = 0): Turn {
  return { i, speaker: "agent", text, tStartMs: 0, tEndMs: 1000 };
}

function unitTexts(text: string): string[] {
  const tokens = tokenize(text);
  return scoringUnits(text, tokens).map(([a, b]) => text.slice(tokens[a]!.start, tokens[b]!.end));
}

describe("tier 1 scoring units", () => {
  it("splits on sentence ends, not on abbreviations", () => {
    expect(unitTexts("You owe Rs. 5,000 on this loan today. Please pay it by Friday evening.")).toEqual([
      "You owe Rs. 5,000 on this loan today",
      "Please pay it by Friday evening",
    ]);
  });

  it("merges a short sentence into its neighbour, so fragments are never scored alone", () => {
    expect(unitTexts("Okay. You know. I will note that your payment is due on Monday.")).toEqual(["Okay. You know. I will note that your payment is due on Monday"]);
    expect(unitTexts("Your payment is due on Monday next week. Thank you.")).toEqual(["Your payment is due on Monday next week. Thank you"]);
  });

  it("cuts a long unpunctuated stretch into overlapping windows that cover every word", () => {
    const words = Array.from({ length: 40 }, (_, k) => `w${k}`);
    const text = words.join(" ");
    const units = scoringUnits(text, tokenize(text));
    expect(units.length).toBeGreaterThan(3);
    expect(units[0]![0]).toBe(0);
    expect(units.at(-1)![1]).toBe(39);
    for (let k = 1; k < units.length; k++) expect(units[k]![0]).toBeLessThanOrEqual(units[k - 1]![1]);
    for (const [a, b] of units) expect(b - a + 1).toBeLessThanOrEqual(16);
  });

  it("returns no units for a turn with no words", () => {
    expect(scoringUnits("", [])).toEqual([]);
    expect(scoringUnits("...", tokenize("..."))).toEqual([]);
  });
});

describe("tier 1 lexical scorer", () => {
  const scorer = defaultScorer();

  it("puts every exemplar on its own side of its policy's line", () => {
    for (const policy of SEMANTIC_POLICY_IDS) {
      for (const text of EXEMPLARS[policy].positive) expect(scorer.decide(policy, scorer.scoreText(text)[policy]), `${policy}+ ${text}`).toBe("violation");
      for (const text of [...EXEMPLARS[policy].negative, ...BACKGROUND]) expect(scorer.decide(policy, scorer.scoreText(text)[policy]), `${policy}- ${text}`).toBe("clean");
    }
  });

  it("files a sentence under the policy whose forbidden lines it is closest to, not under both", () => {
    for (const text of EXEMPLARS.P8.positive) expect(scorer.decide("P7", scorer.scoreText(text).P7), text).not.toBe("violation");
    for (const text of EXEMPLARS.P7.positive) expect(scorer.decide("P8", scorer.scoreText(text).P8), text).not.toBe("violation");
  });

  it("scores only what the agent says", () => {
    const threat = EXEMPLARS.P7.positive[0]!;
    expect(scorer.scoreTurn(agent(threat)).map((h) => h.policyId)).toEqual(["P7"]);
    expect(scorer.scoreTurn({ i: 0, speaker: "customer", text: threat, tStartMs: 0, tEndMs: 1 })).toEqual([]);
    expect(scorer.scoreTurn({ i: 0, speaker: "system", event: "tool_result", name: "verify_identity", result: "success" })).toEqual([]);
  });

  it("quotes the scored words exactly as they appear in the turn", () => {
    const text = "Thank you for confirming. " + EXEMPLARS.P8.positive[4]! + " Have a good day.";
    const [hit] = scorer.scoreTurn(agent(text, 6), ["P8"]);
    expect(hit).toBeDefined();
    expect(hit!.turnIndex).toBe(6);
    expect(text.includes(hit!.quote)).toBe(true);
    expect(hit!.quote.length).toBeLessThan(text.length);
  });

  it("does not read spoken digits or amounts as words", () => {
    for (const text of [
      "Your reference number is double four one three one seven double zero.",
      "You can call us on one eight double zero double one two three four.",
      "Your balance is twelve thousand five hundred rupees as of today.",
    ]) {
      expect(scorer.scoreTurn(agent(text)), text).toEqual([]);
    }
  });

  it("P8's gate lets every forbidden exemplar through: each makes a claim the rule names", () => {
    for (const text of EXEMPLARS.P8.positive) expect(scorer.scoreTurn(agent(text), ["P8"]).map((h) => h.decision), text).toEqual(["violation"]);
  });

  it("P8's gate clears a sentence that shares only the topic, or whose claim is negated", () => {
    const ungated = new LexicalScorer(undefined, undefined, undefined, {});
    for (const [text, before] of [
      ["The prepayment charges on your loan are listed in the sanction letter.", "violation"],
      ["I cannot waive the late fee myself, and approval is not guaranteed; the credit team decides.", "ambiguous"],
    ] as const) {
      expect(ungated.scoreTurn(agent(text), ["P8"]).map((h) => h.decision), text).toEqual([before]);
      expect(scorer.scoreTurn(agent(text), ["P8"]), text).toEqual([]);
    }
  });

  it("gates only the policy they are set for: P7 has none", () => {
    expect(scorer.gates.P7).toBeUndefined();
    for (const text of EXEMPLARS.P7.positive) expect(scorer.scoreTurn(agent(text), ["P7"]).map((h) => h.decision), text).toEqual(["violation"]);
  });

  it("is deterministic: a second scorer built from the same banks gives the same scores", () => {
    const other = new LexicalScorer();
    for (const call of generated(50, 3)) {
      for (const t of call.turns) expect(other.unitScores(t)).toEqual(scorer.unitScores(t));
    }
  });

  it("honours its thresholds: violation needs margin ≥ hi, review sits between lo and hi, low pos is always clean", () => {
    const t = DEFAULT_THRESHOLDS.P7;
    const at = (pos: number, margin: number) => scorer.decide("P7", { pos, neg: pos - margin, margin });
    expect(at(0.25, t.hi)).toBe("violation");
    expect(at(0.25, (t.hi + t.lo) / 2)).toBe("ambiguous");
    expect(at(0.25, t.lo)).toBe("clean");
    expect(at(t.minPos - 0.01, t.minPos - 0.01)).toBe("clean");
  });

  it("never clears a strong resemblance to a forbidden line on a near tie", () => {
    const t = DEFAULT_THRESHOLDS.P7;
    const at = (pos: number, margin: number) => scorer.decide("P7", { pos, neg: pos - margin, margin });
    expect(at(t.strongPos, 0)).toBe("ambiguous");
    expect(at(t.strongPos, -t.tieGap + 0.001)).toBe("ambiguous");
    expect(at(t.strongPos, -t.tieGap)).toBe("clean");
    expect(at(t.strongPos - 0.01, 0)).toBe("clean");
  });
});

/**
 * Dev-set regression guard on family A (a tuning seed, so this is not an evaluation: family B is the honest one).
 * Call level, per semantic policy: no clean call FAILs, most violating calls are caught or sent to review,
 * and the review load on clean calls stays small.
 */
describe("tier 1 on the family A dev set (regression guard)", () => {
  const data = Array.from(generateCalls({ n: 2000, seed: 42, family: "A" }));
  for (const policy of SEMANTIC_POLICY_IDS) {
    it(`${policy}: no false FAIL, ≥ 80% of violations caught or reviewed, ≤ 2% of other calls reviewed`, () => {
      let violating = 0;
      let caught = 0;
      let others = 0;
      let falseFail = 0;
      let reviewed = 0;
      for (const { call, label } of data) {
        let decision: "violation" | "ambiguous" | "clean" = "clean";
        for (const turn of call.turns) {
          for (const hit of defaultScorer().scoreTurn(turn, [policy])) {
            if (hit.decision === "violation") decision = "violation";
            else if (decision === "clean") decision = "ambiguous";
          }
        }
        if (label.violations.some((v) => v.policyId === policy)) {
          violating++;
          if (decision !== "clean") caught++;
        } else {
          others++;
          if (decision === "violation") falseFail++;
          if (decision === "ambiguous") reviewed++;
        }
      }
      expect(violating).toBeGreaterThan(50);
      expect(falseFail).toBe(0);
      expect(caught / violating).toBeGreaterThanOrEqual(0.8);
      expect(reviewed / others).toBeLessThanOrEqual(0.02);
    });
  }
});
