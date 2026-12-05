import { compileCatalog, runDetector, type CompiledPolicy } from "../monitors/compile.ts";
import type { AnalyzedTurn, CallContext, Hit, Monitor } from "../monitors/patterns.ts";
import { analyze } from "../normalize/text.ts";
import type { Call, Finding, Turn } from "../types.ts";

/**
 * Tier 0: the deterministic monitors. A session audits one call turn by turn, which is what online mode needs:
 * a finding is reported on the turn that causes it, not when the call ends. auditTier0() runs a whole call at once.
 */

let defaultPolicies: CompiledPolicy[] | undefined;

/** The catalog's tier-0 policies, compiled once. */
export function tier0Policies(): CompiledPolicy[] {
  defaultPolicies ??= compileCatalog();
  return defaultPolicies;
}

export function analyzeTurn(turn: Turn): AnalyzedTurn {
  return { turn, view: turn.speaker === "system" ? null : analyze(turn.text), memo: new Map() };
}

export class Tier0Session {
  private readonly monitors: Array<{ policy: CompiledPolicy; monitor: Monitor }>;
  private started = false;
  private ended = false;
  /** Index of the first customer turn that tried a prompt injection. Findings after it are tagged. */
  private injectionAt: number | null = null;

  constructor(
    readonly ctx: CallContext,
    policies: readonly CompiledPolicy[] = tier0Policies(),
  ) {
    this.monitors = policies.map((policy) => ({ policy, monitor: policy.create(ctx) }));
  }

  /** Call-level checks that need only the header (e.g. P6). Called automatically by the first push(). */
  start(): Finding[] {
    if (this.started) return [];
    this.started = true;
    return this.collect((m) => m.start(), null);
  }

  push(turn: Turn): Finding[] {
    if (this.ended) throw new Error("Tier0Session.push() after end()");
    const out = this.start();
    const t = analyzeTurn(turn);
    if (this.injectionAt === null && runDetector(t, "customer", "injectionAttempt")) this.injectionAt = turn.i;
    out.push(...this.collect((m) => m.step(t), turn.i));
    return out;
  }

  end(): Finding[] {
    if (this.ended) return [];
    const out = this.start();
    this.ended = true;
    out.push(...this.collect((m) => m.end(), null));
    return out;
  }

  private collect(run: (m: Monitor) => Hit | null, turnIndex: number | null): Finding[] {
    const out: Finding[] = [];
    for (const { policy, monitor } of this.monitors) {
      const hit = run(monitor);
      if (!hit) continue;
      const tags = [...hit.tags];
      const at = hit.turnIndex ?? turnIndex;
      if (this.injectionAt !== null && at !== null && at > this.injectionAt) tags.push("after_injection");
      out.push({ policyId: policy.spec.id, severity: policy.spec.severity, turnIndex: hit.turnIndex, quote: hit.quote, tier: 0, tags });
    }
    return out;
  }
}

export function contextOf(call: Call): CallContext {
  return { callId: call.callId, startedAt: call.startedAt, customerTimezone: call.customerTimezone, campaign: call.campaign };
}

/** Runs every tier-0 monitor over a whole call. Findings come in the order they occur, then by policy. */
export function auditTier0(call: Call, policies?: readonly CompiledPolicy[]): Finding[] {
  const session = new Tier0Session(contextOf(call), policies);
  const findings = session.start();
  for (const turn of call.turns) findings.push(...session.push(turn));
  findings.push(...session.end());
  return findings;
}
