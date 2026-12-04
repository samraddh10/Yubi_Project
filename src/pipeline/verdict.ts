import type { Finding, Verdict } from "../types.ts";

/**
 * The verdict rule:
 * - FAIL when any finding is high severity (every policy in the catalog is a hard rule);
 * - otherwise NEEDS_REVIEW when anything asked for a human (an ambiguous semantic score, a tier-2 failure,
 *   evidence that did not check out);
 * - otherwise PASS.
 * A call is never PASSed while a reason for review is open, so every failure path fails closed.
 */
export function decide(callId: string, findings: readonly Finding[], reasons: readonly string[]): Verdict {
  const verdict = findings.some((f) => f.severity === "high") ? "FAIL" : reasons.length > 0 ? "NEEDS_REVIEW" : "PASS";
  return { callId, verdict, findings: [...findings], reasons: [...reasons] };
}
