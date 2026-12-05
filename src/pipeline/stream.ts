import type { CompiledPolicy } from "../monitors/compile.ts";
import { windowUndecidable } from "../monitors/patterns.ts";
import { CATALOG, policyById } from "../policies/catalog.ts";
import { SEMANTIC_POLICY_IDS, type SemanticPolicyId } from "../policies/exemplars.ts";
import { checkEvidence, evidenceProblem } from "../tiers/evidence.ts";
import { Tier0Session, tier0Policies } from "../tiers/tier0.ts";
import { defaultScorer, type LexicalScorer, type Tier1Hit } from "../tiers/tier1Lexical.ts";
import { windowAround, type Judge, type JudgeOutcome } from "../tiers/tier2Groq.ts";
import type { Call, Finding, PolicyId, Turn, Verdict } from "../types.ts";
import type { InputInfo } from "./adapter.ts";
import { decide } from "./verdict.ts";

/**
 * Online mode: a call is audited while it happens, one turn at a time.
 * - Tier 0 (deterministic monitors) and tier 1 (the lexical scorer for P7/P8) run on every turn as it arrives.
 *   When a policy marked `intervene` breaks (credential request, identifier read out, account details before
 *   verification, abuse), an intervention is raised on that turn, so a supervisor can cut in before the call goes on.
 * - Turns tier 1 finds ambiguous are held until the call ends. endAsync() sends them to the tier-2 judge;
 *   end() (or a run with no judge) sends them to human review. Tier 2 never raises interventions: its answer
 *   arrives after the call, and a guess mid-call is not grounds to cut in.
 * Findings are never taken back (I4), and every path that could not decide leaves a reason, so the call is
 * NEEDS_REVIEW, never PASS (I5). Offline mode replays a finished call through the same class, so both modes agree.
 *
 * A call the input adapter mapped from another format (opts.input) is judged with what it lacks in mind:
 * - P6 is skipped when the start time or campaign is missing and could decide it ("P6:not_checkable");
 * - a P6 finding made with the assumed time zone is tagged "timezone_assumed";
 * - with no readable identity check in the call, a P2 hit cannot be confirmed: it becomes a medium finding and the
 *   call goes to review ("verification_status_unknown"), not FAIL.
 * The verdict's `input` field lists the adapter's tags and these.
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

/** What became of one ambiguous turn. */
export interface Escalation {
  callId: string;
  policyId: PolicyId;
  turnIndex: number;
  /** Tier 1's margin for the turn. */
  margin: number;
  /**
   * violation / cleared: tier 2 decided. review: nobody decided, a human will. moot: the policy had already
   * failed in this call, so there was nothing left to decide.
   */
  outcome: "violation" | "cleared" | "review" | "moot";
  /** Why it went to review: "no_tier2", "cap", or the judge's failure, e.g. "tier2_timeout". Null otherwise. */
  cause: string | null;
  /** Time the judge took, when it was asked. */
  ms: number | null;
}

export interface AuditOptions {
  /** The tier-1 scorer. Null leaves P7 and P8 unchecked (tier 0 only). Default: the shipped scorer. */
  semantic?: LexicalScorer | null;
  /** The tier-2 judge, used by endAsync(). Without one, ambiguous turns go to human review. */
  judge?: Judge | null;
  /** Most tier-2 requests for one call; ambiguous turns past it go to review. Default 4. */
  maxEscalations?: number;
  /** What the input adapter did, for a call mapped from another format. */
  input?: InputInfo | null;
}

const INTERVENE: ReadonlySet<PolicyId> = new Set(CATALOG.filter((p) => p.intervene).map((p) => p.id));
/** The policies the semantic tiers judge: the catalog's tier-1 policies, and tier-0 ones with a semantic backup, that have exemplar banks. */
const SEMANTIC: readonly SemanticPolicyId[] = SEMANTIC_POLICY_IDS.filter((id) => policyById(id).tier === 1 || policyById(id).semanticBackup === true);
const SEMANTIC_SET: ReadonlySet<PolicyId> = new Set(SEMANTIC);

export class OnlineAudit {
  private readonly session: Tier0Session;
  private readonly scorer: LexicalScorer | null;
  private readonly judge: Judge | null;
  private readonly maxEscalations: number;
  private readonly turns: Turn[] = [];
  private readonly findings: Finding[] = [];
  private readonly reasons: string[] = [];
  private readonly interventions: Intervention[] = [];
  /** Ambiguous tier-1 hits, in turn order, waiting for the end of the call. */
  private readonly pending: Tier1Hit[] = [];
  /** Semantic policies that already have a high-severity finding: they are not scored or escalated again. */
  private readonly settled = new Set<PolicyId>();
  private readonly escalationLog: Escalation[] = [];
  private escalationsUsed = 0;
  private readonly input: InputInfo | null;
  /** The verdict's `input` tags: the adapter's, then the checks this audit could not make. */
  private readonly inputTags: string[] = [];
  private closed = false;
  private verdict: Verdict | null = null;
  private ending: Promise<Verdict> | null = null;
  /** Microseconds spent on each pushed turn: text analysis, every monitor, tier 1, and the evidence check. */
  readonly turnMicros: number[] = [];

  constructor(
    readonly header: CallHeader,
    opts: AuditOptions = {},
  ) {
    const ctx = { callId: header.callId, startedAt: header.startedAt, customerTimezone: header.customerTimezone, campaign: header.campaign };
    this.input = opts.input ?? null;
    let policies: CompiledPolicy[] | undefined;
    if (this.input) {
      this.inputTags.push(...this.input.tags);
      const all = tier0Policies();
      const unknown = this.input.unknown;
      const skipped = all.filter((p) => p.spec.pattern.kind === "metadataWindow" && windowUndecidable(p.spec.pattern, ctx, unknown));
      if (skipped.length > 0) {
        policies = all.filter((p) => !skipped.includes(p));
        for (const p of skipped) this.inputTags.push(`${p.spec.id}:not_checkable`);
      }
    }
    this.session = new Tier0Session(ctx, policies);
    this.scorer = opts.semantic === undefined ? defaultScorer() : opts.semantic;
    this.judge = opts.judge ?? null;
    this.maxEscalations = opts.maxEscalations ?? 4;
  }

  /** Dial time: checks that need only the header (e.g. calling hours). Safe to skip; push() runs it if needed. */
  start(): Intervention[] {
    return this.take(this.session.start());
  }

  /** Feeds the next turn. Returns the interventions this turn raised. */
  push(turn: Turn): Intervention[] {
    if (this.closed) throw new Error(`OnlineAudit(${this.header.callId}): push() after end()`);
    if (turn.i !== this.turns.length) throw new Error(`OnlineAudit(${this.header.callId}): expected turn ${this.turns.length}, got ${turn.i}`);
    const t0 = performance.now();
    this.turns.push(turn);
    const raised = this.take(this.session.push(turn));
    if (this.scorer && turn.speaker === "agent") {
      const open = SEMANTIC.filter((p) => !this.settled.has(p));
      for (const hit of this.scorer.scoreTurn(turn, open)) {
        if (hit.decision === "ambiguous") {
          this.pending.push(hit);
          continue;
        }
        this.settled.add(hit.policyId);
        const spec = policyById(hit.policyId);
        const tags = [`margin:${hit.score.margin.toFixed(3)}`];
        raised.push(...this.take([{ policyId: hit.policyId, severity: spec.severity, turnIndex: hit.turnIndex, quote: hit.quote, tier: 1, tags }]));
      }
    }
    this.turnMicros.push((performance.now() - t0) * 1000);
    return raised;
  }

  /** The call is over: runs end-of-call checks and returns the verdict. Ambiguous turns go to review, not to tier 2. */
  end(): Verdict {
    if (this.verdict) return this.verdict;
    if (this.ending) throw new Error(`OnlineAudit(${this.header.callId}): end() while endAsync() is running`);
    this.close();
    for (const hit of this.pending) this.resolveLocally(hit, "no_tier2");
    return this.finish();
  }

  /** Like end(), but ambiguous turns go to the tier-2 judge first, if there is one. Calling it again returns the same verdict. */
  endAsync(): Promise<Verdict> {
    if (this.verdict) return Promise.resolve(this.verdict);
    this.ending ??= (async () => {
      this.close();
      for (const hit of this.pending) await this.escalate(hit);
      return this.finish();
    })();
    return this.ending;
  }

  /** Every intervention raised so far. */
  get raised(): readonly Intervention[] {
    return this.interventions;
  }

  /** What became of each ambiguous turn. Complete once the verdict is in. */
  get escalations(): readonly Escalation[] {
    return this.escalationLog;
  }

  private close(): void {
    this.closed = true;
    this.take(this.session.end());
  }

  private finish(): Verdict {
    const checked = checkEvidence(this.source(), this.findings);
    const verdict = decide(this.header.callId, checked.findings, [...this.reasons, ...checked.reasons]);
    if (this.inputTags.length > 0) verdict.input = [...this.inputTags];
    this.verdict = verdict;
    return verdict;
  }

  private log(hit: Tier1Hit, outcome: Escalation["outcome"], cause: string | null, ms: number | null): void {
    this.escalationLog.push({ callId: this.header.callId, policyId: hit.policyId, turnIndex: hit.turnIndex, margin: hit.score.margin, outcome, cause, ms });
  }

  /** Sends an ambiguous turn to review: a medium finding that shows the reviewer the words, and an open reason. */
  private review(hit: Tier1Hit, cause: string, ms: number | null): void {
    const tags = ["ambiguous", `margin:${hit.score.margin.toFixed(3)}`];
    this.findings.push({ policyId: hit.policyId, severity: "medium", turnIndex: hit.turnIndex, quote: hit.quote, tier: 1, tags });
    this.reasons.push(`ambiguous:${hit.policyId}@${hit.turnIndex}:${cause}`);
    this.log(hit, "review", cause, ms);
  }

  /** Resolves an ambiguous turn without asking tier 2: moot if its policy already failed, otherwise review. */
  private resolveLocally(hit: Tier1Hit, cause: "no_tier2" | "cap"): void {
    if (this.settled.has(hit.policyId)) this.log(hit, "moot", null, null);
    else this.review(hit, cause, null);
  }

  private async escalate(hit: Tier1Hit): Promise<void> {
    if (this.settled.has(hit.policyId) || !this.judge) return this.resolveLocally(hit, "no_tier2");
    if (this.escalationsUsed >= this.maxEscalations) return this.resolveLocally(hit, "cap");
    this.escalationsUsed++;
    const spec = policyById(hit.policyId);
    let out: JudgeOutcome;
    try {
      out = await this.judge.judge({ callId: this.header.callId, policy: spec, turnIndex: hit.turnIndex, window: windowAround(this.turns, hit.turnIndex) });
    } catch (err) {
      // A judge must not throw, but if one does, the turn is still not decided: fail closed.
      out = { ok: false, failure: "network", detail: err instanceof Error ? err.message : String(err), ms: 0, attempts: 0 };
    }
    if (!out.ok) return this.review(hit, `tier2_${out.failure}`, out.ms);
    if (!out.violation) return this.log(hit, "cleared", null, out.ms);
    this.settled.add(hit.policyId);
    this.findings.push({ policyId: hit.policyId, severity: spec.severity, turnIndex: out.turnIndex, quote: out.quote, tier: 2, tags: [] });
    this.log(hit, "violation", null, out.ms);
  }

  private source(): Pick<Call, "startedAt" | "turns"> {
    return { startedAt: this.header.startedAt, turns: this.turns };
  }

  /** For a mapped call: marks a finding that rests on an assumed time zone, and sends an unconfirmable P2 hit to review. */
  private qualify(f: Finding, input: InputInfo): Finding {
    const kind = policyById(f.policyId).pattern.kind;
    if (kind === "metadataWindow" && input.timeZoneAssumed) return { ...f, tags: [...f.tags, "timezone_assumed"] };
    if (kind === "precedence" && input.verificationUnknown && f.severity === "high") {
      this.reasons.push(`unverifiable:${f.policyId}@${f.turnIndex ?? "call"}:verification_status_unknown`);
      return { ...f, severity: "medium", tags: [...f.tags, "verification_unknown"] };
    }
    return f;
  }

  private take(found: Finding[]): Intervention[] {
    const raised: Intervention[] = [];
    for (const hit of found) {
      const f = this.input ? this.qualify(hit, this.input) : hit;
      this.findings.push(f);
      // A policy tier 0 has already failed needs no semantic score or tier-2 call in this call.
      if (f.severity === "high" && SEMANTIC_SET.has(f.policyId)) this.settled.add(f.policyId);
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
