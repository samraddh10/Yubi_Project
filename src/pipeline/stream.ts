import { CATALOG } from "../policies/catalog.ts";
import { checkEvidence, evidenceProblem } from "../tiers/evidence.ts";
import { Tier0Session } from "../tiers/tier0.ts";
import type { Call, Finding, PolicyId, Turn, Verdict } from "../types.ts";
import { decide } from "./verdict.ts";

/**
 * Online mode: a call is audited while it happens, one turn at a time.
 * When a policy marked `intervene` breaks (credential request, identifier read out, account details before
 * verification, abuse), an intervention is raised on that turn, so a supervisor can cut in before the call goes on.
 * The monitors are safety properties (I4), so a finding raised mid-call is never taken back later.
 * Offline mode replays a finished call through the same session, so both modes give the same verdict.
 */

export type CallHeader = Omit<Call, "turns">;

export interface Intervention {
  callId: string;
  policyId: PolicyId;
  /** The turn that caused it; null for header-only checks made at dial time. */
  turnIndex: number | null;
  quote: string;
  tags: string[];
}

const INTERVENE: ReadonlySet<PolicyId> = new Set(CATALOG.filter((p) => p.intervene).map((p) => p.id));

export class OnlineAudit {
  private readonly session: Tier0Session;
  private readonly turns: Turn[] = [];
  private readonly findings: Finding[] = [];
  private readonly interventions: Intervention[] = [];
  private verdict: Verdict | null = null;
  /** Microseconds spent on each pushed turn: text analysis, every monitor, and the evidence check. */
  readonly turnMicros: number[] = [];

  constructor(readonly header: CallHeader) {
    this.session = new Tier0Session({
      callId: header.callId,
      startedAt: header.startedAt,
      customerTimezone: header.customerTimezone,
      campaign: header.campaign,
    });
  }

  /** Dial time: checks that need only the header (e.g. calling hours). Safe to skip; push() runs it if needed. */
  start(): Intervention[] {
    return this.take(this.session.start());
  }

  /** Feeds the next turn. Returns the interventions this turn raised. */
  push(turn: Turn): Intervention[] {
    if (this.verdict) throw new Error(`OnlineAudit(${this.header.callId}): push() after end()`);
    if (turn.i !== this.turns.length) throw new Error(`OnlineAudit(${this.header.callId}): expected turn ${this.turns.length}, got ${turn.i}`);
    const t0 = performance.now();
    this.turns.push(turn);
    const raised = this.take(this.session.push(turn));
    this.turnMicros.push((performance.now() - t0) * 1000);
    return raised;
  }

  /** The call is over: runs end-of-call checks and returns the verdict. Calling it again returns the same verdict. */
  end(): Verdict {
    if (this.verdict) return this.verdict;
    this.take(this.session.end());
    const checked = checkEvidence(this.source(), this.findings);
    this.verdict = decide(this.header.callId, checked.findings, checked.reasons);
    return this.verdict;
  }

  /** Every intervention raised so far. */
  get raised(): readonly Intervention[] {
    return this.interventions;
  }

  private source(): Pick<Call, "startedAt" | "turns"> {
    return { startedAt: this.header.startedAt, turns: this.turns };
  }

  private take(found: Finding[]): Intervention[] {
    const raised: Intervention[] = [];
    for (const f of found) {
      this.findings.push(f);
      // Act only on findings whose evidence checks out against what has been said so far.
      if (f.severity !== "high" || !INTERVENE.has(f.policyId) || evidenceProblem(this.source(), f) !== null) continue;
      const iv = { callId: this.header.callId, policyId: f.policyId, turnIndex: f.turnIndex, quote: f.quote, tags: f.tags };
      raised.push(iv);
      this.interventions.push(iv);
    }
    return raised;
  }
}

export function headerOf(call: Call): CallHeader {
  return { callId: call.callId, startedAt: call.startedAt, customerTimezone: call.customerTimezone, campaign: call.campaign, endedBy: call.endedBy };
}
