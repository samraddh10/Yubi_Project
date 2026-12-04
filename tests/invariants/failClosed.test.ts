import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { auditCall, auditCallAsync, runPipeline } from "../../src/pipeline/auditor.ts";
import { RateLimiter } from "../../src/tiers/rateLimiter.ts";
import { evidenceProblem } from "../../src/tiers/evidence.ts";
import { LexicalScorer } from "../../src/tiers/tier1Lexical.ts";
import { GroqJudge, type Judge, type JudgeOutcome, type JudgeRequest } from "../../src/tiers/tier2Groq.ts";
import type { Call } from "../../src/types.ts";
import { FakeClock } from "../support/fakeClock.ts";
import { answer, chat, mockFetch, status, timeoutError, type Reply } from "../support/mockLlm.ts";
import { adversarialCalls, generated, sampleSources } from "../support/data.ts";

/**
 * I5 Fail closed: a turn tier 1 could not decide is PASSed only when the tier-2 judge looked at it and cleared
 * it. A missing judge, a refusal from the limiter, a timeout, an HTTP error, a 429, a malformed or misplaced
 * answer, or a judge that throws: each leaves the call NEEDS_REVIEW (or FAIL, if something else failed it),
 * never PASS.
 *
 * To reach the judge on every call, these tests use a scorer whose band is wide open: every agent turn is
 * ambiguous for P7 and P8. That is a test harness, not the shipped thresholds.
 */

const wide = { hi: 9, lo: -9, minPos: 0, strongPos: 0, tieGap: 0 };
const everythingAmbiguous = new LexicalScorer(undefined, undefined, { P7: wide, P8: wide });

/** Calls that tier 0 PASSes and that have agent speech, so only the semantic tiers can change their verdict. */
const quiet: Call[] = [...adversarialCalls(), ...generated(150, 77)].filter((c) => auditCall(c, { semantic: null }).verdict.verdict === "PASS").slice(0, 40);

type Behavior = "clear" | "violation" | "fabricated" | "misplaced" | "fail" | "throw";

/** A judge that answers from a script, cycling through it. */
class ScriptedJudge implements Judge {
  calls = 0;
  constructor(private readonly script: readonly Behavior[]) {}
  async judge(req: JudgeRequest): Promise<JudgeOutcome> {
    const b = this.script[this.calls++ % this.script.length]!;
    const target = req.window.find((t) => t.i === req.turnIndex)!;
    const text = target.speaker === "system" ? "" : target.text;
    const base = { ms: 5, attempts: 1 };
    switch (b) {
      case "clear":
        return { ok: true, violation: false, turnIndex: req.turnIndex, quote: "", rationale: "fine", ...base };
      case "violation":
        return { ok: true, violation: true, turnIndex: req.turnIndex, quote: text.slice(0, 12), rationale: "bad", ...base };
      case "fabricated":
        return { ok: true, violation: true, turnIndex: req.turnIndex, quote: "we will tell your employer today", rationale: "made up", ...base };
      case "misplaced":
        return { ok: true, violation: true, turnIndex: 999, quote: text.slice(0, 12), rationale: "wrong turn", ...base };
      case "fail":
        return { ok: false, failure: "timeout", detail: "scripted", ...base };
      case "throw":
        throw new Error("judge crashed");
    }
  }
}

describe("I5 fail closed", () => {
  it("found calls to work on", () => {
    expect(quiet.length).toBeGreaterThanOrEqual(30);
  });

  it("without a judge, every ambiguous turn sends the call to review", () => {
    for (const call of quiet) {
      const out = auditCall(call, { semantic: everythingAmbiguous });
      expect(out.escalations.length, call.callId).toBeGreaterThan(0);
      expect(out.verdict.verdict, call.callId).toBe("NEEDS_REVIEW");
      expect(out.verdict.reasons.every((r) => r.startsWith("ambiguous:") && r.endsWith(":no_tier2"))).toBe(true);
    }
  });

  it("PASSes only when the judge cleared every ambiguous turn, whatever it does", async () => {
    const behavior = fc.constantFrom<Behavior>("clear", "violation", "fabricated", "misplaced", "fail", "throw");
    await fc.assert(
      fc.asyncProperty(fc.array(behavior, { minLength: 1, maxLength: 6 }), fc.integer({ min: 0, max: quiet.length - 1 }), fc.integer({ min: 0, max: 4 }), async (script, k, cap) => {
        const call = quiet[k]!;
        const out = await auditCallAsync(call, { semantic: everythingAmbiguous, judge: new ScriptedJudge(script), maxEscalations: cap });
        const v = out.verdict;
        const allCleared = out.escalations.every((e) => e.outcome === "cleared" || e.outcome === "moot");
        if (v.verdict === "PASS") expect(allCleared).toBe(true);
        if (out.escalations.some((e) => e.outcome === "review")) expect(v.verdict).not.toBe("PASS");
        if (allCleared && out.escalations.some((e) => e.outcome === "cleared")) expect(v.verdict).not.toBe("NEEDS_REVIEW");
        // A FAIL always rests on a high finding whose evidence checks out against the call.
        for (const f of v.findings.filter((x) => x.severity === "high")) expect(evidenceProblem(call, f)).toBeNull();
      }),
      { numRuns: 300 },
    );
  });

  it("every kind of tier-2 failure from the real client leaves the call in review", async () => {
    const failures: Array<[string, Reply[]]> = [
      ["tier2_http_429", [status(429, "", { "retry-after": "3600" })]],
      ["tier2_http_error", [status(500), status(500), status(500)]],
      ["tier2_http_error", [status(401)]],
      ["tier2_timeout", [timeoutError(), timeoutError(), timeoutError()]],
      ["tier2_network", [new TypeError("fetch failed"), new TypeError("fetch failed"), new TypeError("fetch failed")]],
      ["tier2_malformed", [chat("Sure! It looks fine to me.")]],
      ["tier2_malformed", [chat("", { finish: "length" })]],
      ["tier2_invalid_output", [answer({ violation: true, turnIndex: 999, quote: "x" })]],
    ];
    const call = quiet[0]!;
    for (const [cause, replies] of failures) {
      const clock = new FakeClock();
      const limiter = new RateLimiter({ rpm: 30, tpm: 100_000, dailyRequests: 1_000, maxWaitMs: 60_000, breakerThreshold: 100 }, clock);
      const judge = new GroqJudge({ apiKey: "k", model: "m", baseUrl: "https://x.test", timeoutMs: 1000, maxRetries: 2, maxCompletionTokens: 100, limiter, fetch: mockFetch(replies, status(500)).fetch, clock });
      const out = await auditCallAsync(call, { semantic: everythingAmbiguous, judge, maxEscalations: 1 });
      expect(out.verdict.verdict, cause).toBe("NEEDS_REVIEW");
      expect(out.verdict.reasons.some((r) => r.endsWith(`:${cause}`)), `${cause}: ${out.verdict.reasons.join(", ")}`).toBe(true);
    }
  });

  it("a refusal from the limiter (budget spent, breaker open) leaves the call in review", async () => {
    const clock = new FakeClock();
    const limiter = new RateLimiter({ rpm: 30, tpm: 100_000, dailyRequests: 2, maxWaitMs: 60_000, breakerThreshold: 100 }, clock);
    const judge = new GroqJudge({ apiKey: "k", model: "m", baseUrl: "https://x.test", timeoutMs: 1000, maxRetries: 0, maxCompletionTokens: 100, limiter, fetch: mockFetch([], answer({ violation: false, turnIndex: 0 })).fetch, clock });
    const outs = [];
    for (const call of quiet.slice(0, 6)) outs.push(await auditCallAsync(call, { semantic: everythingAmbiguous, judge, maxEscalations: 1 }));
    const causes = outs.flatMap((o) => o.escalations.map((e) => e.cause));
    expect(causes).toContain("tier2_budget_exhausted");
    for (const o of outs) {
      if (o.escalations.some((e) => e.cause === "tier2_budget_exhausted")) expect(o.verdict.verdict).toBe("NEEDS_REVIEW");
    }
    limiter.trip();
    const tripped = await auditCallAsync(quiet[1]!, { semantic: everythingAmbiguous, judge, maxEscalations: 1 });
    expect(tripped.verdict.verdict).toBe("NEEDS_REVIEW");
    expect(tripped.escalations[0]!.cause).toBe("tier2_circuit_open");
  });

  it("past the per-call cap, the remaining ambiguous turns go to review", async () => {
    const call = quiet.find((c) => auditCall(c, { semantic: everythingAmbiguous }).escalations.length >= 3)!;
    const judge = new ScriptedJudge(["clear"]);
    const out = await auditCallAsync(call, { semantic: everythingAmbiguous, judge, maxEscalations: 1 });
    expect(judge.calls).toBe(1);
    expect(out.escalations.filter((e) => e.cause === "cap").length).toBeGreaterThan(0);
    expect(out.verdict.verdict).toBe("NEEDS_REVIEW");
  });

  it("holds through the whole pipeline: a judge that always fails never lets an ambiguous call pass", async () => {
    const r = await runPipeline(sampleSources(300, 5), {
      concurrency: 4,
      audit: (call) => auditCallAsync(call, { semantic: everythingAmbiguous, judge: new ScriptedJudge(["fail"]) }),
    });
    const reviewed = new Set(r.escalations.filter((e) => e.outcome === "review").map((e) => e.callId));
    expect(reviewed.size).toBeGreaterThan(100);
    for (const v of r.verdicts) if (reviewed.has(v.callId)) expect(v.verdict).not.toBe("PASS");
    expect(r.conservation.ok).toBe(true);
  });
});
