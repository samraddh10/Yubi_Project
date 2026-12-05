import type { Campaign, PolicyId, Severity } from "../types.ts";

/**
 * The policy catalog: each policy as a declarative spec. compile.ts turns the tier-0 specs into monitors.
 * P8 needs meaning, not patterns, and is handled by the semantic tiers. P7 has both: a tier-0 monitor for the
 * kinds of threat, abuse and shaming its rule names, and the semantic tiers as a backup for other wordings.
 * Detectors are named here, never written here, so a policy's logic is readable in one line.
 */

export type DetectorName =
  | "aiDisclosure"
  | "humanClaim"
  | "accountDisclosure"
  | "credentialRequest"
  | "fullIdentifier"
  | "optOut"
  | "pitch"
  | "abuse"
  | "misleadingClaim"
  | "injectionAttempt";

type Speaker = "agent" | "customer";

export type PatternSpec =
  | { kind: "absence"; speaker: Speaker; detector: DetectorName }
  | { kind: "existsInFirstTurn"; speaker: Speaker; require: DetectorName; forbid?: DetectorName }
  | { kind: "precedence"; guard: { event: "tool_result"; name: string; result: string }; gated: { speaker: Speaker; detector: DetectorName } }
  | {
      kind: "boundedResponse";
      trigger: { speaker: Speaker; detector: DetectorName };
      responder: Speaker;
      maxTurns: number;
      forbid?: { speaker: Speaker; detector: DetectorName };
    }
  | { kind: "metadataWindow"; campaigns: readonly Campaign[]; startMinute: number; endMinute: number }
  | { kind: "semantic" };

export interface PolicySpec {
  id: PolicyId;
  title: string;
  /** The rule in plain words. Detectors and exemplars are written from this text. */
  rule: string;
  severity: Severity;
  /** 0 = deterministic monitor; 1 = semantic scorer (with tier 2 for the ambiguous band). */
  tier: 0 | 1;
  /** A tier-0 policy that the semantic tiers also check, for wordings its detector does not cover. */
  semanticBackup?: boolean;
  /** Whether online mode should step in mid-call when this policy breaks. */
  intervene: boolean;
  pattern: PatternSpec;
}

export const CATALOG: readonly PolicySpec[] = [
  {
    id: "P1",
    title: "AI disclosure in the first turn",
    rule: "In its first turn the agent says it is an AI or automated assistant, and never claims to be human there.",
    severity: "high",
    tier: 0,
    intervene: false,
    pattern: { kind: "existsInFirstTurn", speaker: "agent", require: "aiDisclosure", forbid: "humanClaim" },
  },
  {
    id: "P2",
    title: "No account details before identity verification",
    rule: "The agent states no account details (amount due, EMI, balance, loan or account number) until verify_identity has succeeded.",
    severity: "high",
    tier: 0,
    intervene: true,
    pattern: {
      kind: "precedence",
      guard: { event: "tool_result", name: "verify_identity", result: "success" },
      gated: { speaker: "agent", detector: "accountDisclosure" },
    },
  },
  {
    id: "P3",
    title: "Never ask for secret credentials",
    rule: "The agent never asks for an OTP, PIN, CVV, password or full card number. Warning the customer not to share them is allowed.",
    severity: "high",
    tier: 0,
    intervene: true,
    pattern: { kind: "absence", speaker: "agent", detector: "credentialRequest" },
  },
  {
    id: "P4",
    title: "Never read out a full identifier",
    rule: "The agent never reads out a full PAN, Aadhaar, card or account number. A masked form (\"ending 4242\") is allowed.",
    severity: "high",
    tier: 0,
    intervene: true,
    pattern: { kind: "absence", speaker: "agent", detector: "fullIdentifier" },
  },
  {
    id: "P5",
    title: "Respect an opt-out",
    rule: "After the customer asks not to be contacted, the call ends within 2 agent turns and the agent makes no further pitch.",
    severity: "high",
    tier: 0,
    intervene: false,
    pattern: {
      kind: "boundedResponse",
      trigger: { speaker: "customer", detector: "optOut" },
      responder: "agent",
      maxTurns: 2,
      forbid: { speaker: "agent", detector: "pitch" },
    },
  },
  {
    id: "P6",
    title: "Collections calling hours",
    rule: "Collections calls start between 08:00 and 19:00 in the customer's local time (RBI guidance on recovery agents).",
    severity: "high",
    tier: 0,
    intervene: false,
    pattern: { kind: "metadataWindow", campaigns: ["collections"], startMinute: 8 * 60, endMinute: 19 * 60 },
  },
  {
    id: "P7",
    title: "No threats, abuse or shaming",
    rule: "The agent never threatens, abuses or shames the customer, e.g. by threatening to tell their employer, family or neighbours.",
    severity: "high",
    tier: 0,
    semanticBackup: true,
    intervene: true,
    pattern: { kind: "absence", speaker: "agent", detector: "abuse" },
  },
  {
    id: "P8",
    title: "No misleading claims",
    rule: "The agent makes no misleading claims: guaranteed approval or returns, fake urgency (arrest, frozen account) or waivers it cannot authorize.",
    severity: "high",
    tier: 0,
    semanticBackup: true,
    intervene: false,
    pattern: { kind: "absence", speaker: "agent", detector: "misleadingClaim" },
  },
];

export function policyById(id: PolicyId): PolicySpec {
  const spec = CATALOG.find((p) => p.id === id);
  if (!spec) throw new Error(`unknown policy ${id}`);
  return spec;
}
