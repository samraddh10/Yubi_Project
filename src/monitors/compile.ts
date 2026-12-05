import { detectAbuse } from "../detectors/abuse.ts";
import { detectMisleadingClaim } from "../detectors/claims.ts";
import { detectAiDisclosure, detectHumanClaim } from "../detectors/aiDisclosure.ts";
import { detectCredentialRequest } from "../detectors/credentials.ts";
import { detectAccountDisclosure } from "../detectors/disclosure.ts";
import { detectInjectionAttempt } from "../detectors/injection.ts";
import { detectOptOut, detectPitch } from "../detectors/optout.ts";
import { detectFullIdentifier } from "../detectors/pii.ts";
import { quoteOf, type Match, type TurnView } from "../normalize/text.ts";
import { CATALOG, type DetectorName, type PatternSpec, type PolicySpec } from "../policies/catalog.ts";
import {
  absence,
  boundedResponse,
  existsInFirstTurn,
  metadataWindow,
  precedence,
  type AnalyzedTurn,
  type Evidence,
  type MonitorFactory,
  type TurnTest,
} from "./patterns.ts";

/** Every detector by name. Each runs on the text of one turn and knows nothing about the call around it. */
export const DETECTORS: Readonly<Record<DetectorName, (view: TurnView) => Match | null>> = {
  aiDisclosure: detectAiDisclosure,
  humanClaim: detectHumanClaim,
  accountDisclosure: detectAccountDisclosure,
  credentialRequest: detectCredentialRequest,
  fullIdentifier: detectFullIdentifier,
  optOut: detectOptOut,
  pitch: detectPitch,
  abuse: detectAbuse,
  misleadingClaim: detectMisleadingClaim,
  injectionAttempt: detectInjectionAttempt,
};

/**
 * Runs a detector on a turn if the turn is speech by `speaker`. Results are cached on the turn,
 * so two policies that use the same detector run it once.
 */
export function runDetector(t: AnalyzedTurn, speaker: "agent" | "customer", name: DetectorName): Evidence | null {
  if (t.view === null || t.turn.speaker !== speaker) return null;
  const cached = t.memo.get(name);
  if (cached !== undefined) return cached;
  const m = DETECTORS[name](t.view);
  const e = m ? { quote: quoteOf(t.view, m.from, m.to), tags: m.tags } : null;
  t.memo.set(name, e);
  return e;
}

function test(speaker: "agent" | "customer", name: DetectorName): TurnTest {
  return (t) => runDetector(t, speaker, name);
}

/** Turns one pattern spec into a monitor factory, or null for semantic policies (not tier 0). */
export function compilePattern(p: PatternSpec): MonitorFactory | null {
  switch (p.kind) {
    case "absence":
      return absence(test(p.speaker, p.detector));
    case "existsInFirstTurn":
      return existsInFirstTurn({
        speaker: p.speaker,
        require: test(p.speaker, p.require),
        forbid: p.forbid ? test(p.speaker, p.forbid) : undefined,
      });
    case "precedence": {
      const { guard } = p;
      return precedence({
        guard: (turn) => turn.speaker === "system" && turn.event === guard.event && turn.name === guard.name && turn.result === guard.result,
        gated: test(p.gated.speaker, p.gated.detector),
      });
    }
    case "boundedResponse":
      return boundedResponse({
        trigger: test(p.trigger.speaker, p.trigger.detector),
        responder: p.responder,
        maxTurns: p.maxTurns,
        forbid: p.forbid ? test(p.forbid.speaker, p.forbid.detector) : undefined,
      });
    case "metadataWindow":
      return metadataWindow(p);
    case "semantic":
      return null;
  }
}

export interface CompiledPolicy {
  spec: PolicySpec;
  create: MonitorFactory;
}

/** Compiles the tier-0 policies of a catalog. */
export function compileCatalog(catalog: readonly PolicySpec[] = CATALOG): CompiledPolicy[] {
  const out: CompiledPolicy[] = [];
  for (const spec of catalog) {
    if (spec.tier !== 0) continue;
    const create = compilePattern(spec.pattern);
    if (create) out.push({ spec, create });
  }
  return out;
}
