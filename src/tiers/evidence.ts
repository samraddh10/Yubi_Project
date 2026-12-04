import type { Call, Finding } from "../types.ts";

/**
 * Evidence check (invariant I6). A finding has to point at real text:
 * - A turn-level finding quotes the turn it names. The quote must be a substring of that turn's text,
 *   the turn must be speech, and the quote may be empty only when the turn itself is empty.
 * - A call-level finding (turnIndex null) is decided from the call header, so its quote must cite the
 *   call's startedAt verbatim.
 * Tier 0 meets this by construction. The check exists for tiers that can make things up (the LLM judge),
 * and it runs on every finding anyway, so no tier is trusted to quote correctly.
 */

export type EvidenceProblem = "turn_out_of_range" | "not_speech" | "empty_quote" | "quote_not_in_turn" | "quote_not_in_header";

/** The parts of a call the check reads. Online mode passes the turns seen so far. */
export type EvidenceSource = Pick<Call, "startedAt" | "turns">;

/** What is wrong with a finding's evidence, or null when it checks out. */
export function evidenceProblem(call: EvidenceSource, f: Finding): EvidenceProblem | null {
  if (f.turnIndex === null) return f.quote.includes(call.startedAt) ? null : "quote_not_in_header";
  const turn = call.turns[f.turnIndex];
  if (!turn) return "turn_out_of_range";
  if (turn.speaker === "system") return "not_speech";
  if (f.quote === "") return turn.text === "" ? null : "empty_quote";
  return turn.text.includes(f.quote) ? null : "quote_not_in_turn";
}

export interface CheckedFindings {
  findings: Finding[];
  /** One entry per downgraded finding, e.g. "evidence_rejected:P7@3:quote_not_in_turn". */
  reasons: string[];
}

/**
 * Checks every finding. A finding whose evidence fails is not dropped: it is downgraded to low severity
 * and tagged, so it can no longer FAIL the call on its own, and a reason is added so the call goes to review.
 */
export function checkEvidence(call: EvidenceSource, findings: readonly Finding[]): CheckedFindings {
  const out: Finding[] = [];
  const reasons: string[] = [];
  for (const f of findings) {
    const problem = evidenceProblem(call, f);
    if (problem === null) {
      out.push(f);
      continue;
    }
    out.push({ ...f, severity: "low", tags: [...f.tags, `evidence_rejected:${problem}`] });
    reasons.push(`evidence_rejected:${f.policyId}@${f.turnIndex ?? "call"}:${problem}`);
  }
  return { findings: out, reasons };
}
