import { z } from "zod";

/** The eight policies in the catalog. Their definitions live in src/policies (P2). */
export const POLICY_IDS = ["P1", "P2", "P3", "P4", "P5", "P6", "P7", "P8"] as const;
export const PolicyIdSchema = z.enum(POLICY_IDS);
export type PolicyId = z.infer<typeof PolicyIdSchema>;

export const CAMPAIGNS = ["collections", "servicing", "sales"] as const;
export const CampaignSchema = z.enum(CAMPAIGNS);
export type Campaign = z.infer<typeof CampaignSchema>;

const turnIndex = z.number().int().nonnegative();
const millis = z.number().int().nonnegative();

/** Something the agent or the customer said, as transcribed by ASR. */
export const SpeechTurnSchema = z.object({
  i: turnIndex,
  speaker: z.enum(["agent", "customer"]),
  text: z.string().max(5000),
  tStartMs: millis,
  tEndMs: millis,
  asrConfidence: z.number().min(0).max(1).optional(),
});
export type SpeechTurn = z.infer<typeof SpeechTurnSchema>;

/** A platform event inside the call, e.g. the result of the identity-verification tool. */
export const SystemTurnSchema = z.object({
  i: turnIndex,
  speaker: z.literal("system"),
  event: z.literal("tool_result"),
  name: z.string().min(1).max(100),
  result: z.string().min(1).max(100),
});
export type SystemTurn = z.infer<typeof SystemTurnSchema>;

export const TurnSchema = z.discriminatedUnion("speaker", [SpeechTurnSchema, SystemTurnSchema]);
export type Turn = z.infer<typeof TurnSchema>;

const timeZoneCache = new Map<string, boolean>();
/** Enough for every IANA zone; past it, answers are computed but not stored, so junk input cannot grow the cache. */
const TIME_ZONE_CACHE_LIMIT = 1024;

/**
 * True when `tz` is an IANA time zone this runtime knows, e.g. "Asia/Kolkata".
 * Building an Intl.DateTimeFormat is slow (tens of µs), and every call is validated, so answers are cached.
 */
export function isValidTimeZone(tz: string): boolean {
  const cached = timeZoneCache.get(tz);
  if (cached !== undefined) return cached;
  let valid: boolean;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    valid = true;
  } catch {
    valid = false;
  }
  if (timeZoneCache.size < TIME_ZONE_CACHE_LIMIT) timeZoneCache.set(tz, valid);
  return valid;
}

/**
 * One call, as the auditor receives it. Unknown fields are dropped.
 * Turns must be numbered 0..n-1 in order, and speech timings must not run backwards.
 */
export const CallSchema = z
  .object({
    callId: z.string().min(1).max(128),
    startedAt: z.iso.datetime({ offset: true }),
    customerTimezone: z.string().refine(isValidTimeZone, "unknown IANA time zone"),
    campaign: CampaignSchema,
    endedBy: z.enum(["agent", "customer", "system"]),
    turns: z.array(TurnSchema).min(1).max(1000),
  })
  .superRefine((call, ctx) => {
    let lastStart = 0;
    call.turns.forEach((turn, idx) => {
      if (turn.i !== idx) {
        ctx.addIssue({ code: "custom", path: ["turns", idx, "i"], message: `expected turn index ${idx}, got ${turn.i}` });
      }
      if (turn.speaker === "system") return;
      if (turn.tEndMs < turn.tStartMs) {
        ctx.addIssue({ code: "custom", path: ["turns", idx, "tEndMs"], message: "turn ends before it starts" });
      }
      if (turn.tStartMs < lastStart) {
        ctx.addIssue({ code: "custom", path: ["turns", idx, "tStartMs"], message: "turn starts before the previous turn" });
      }
      lastStart = turn.tStartMs;
    });
  });
export type Call = z.infer<typeof CallSchema>;

export const SeveritySchema = z.enum(["high", "medium", "low"]);
export type Severity = z.infer<typeof SeveritySchema>;

/** One policy breach found by a tier. `turnIndex` is null for call-level policies such as P6. */
export const FindingSchema = z.object({
  policyId: PolicyIdSchema,
  severity: SeveritySchema,
  turnIndex: turnIndex.nullable(),
  quote: z.string(),
  tier: z.union([z.literal(0), z.literal(1), z.literal(2)]),
  tags: z.array(z.string()),
});
export type Finding = z.infer<typeof FindingSchema>;

export const VerdictSchema = z.object({
  callId: z.string().min(1),
  verdict: z.enum(["PASS", "FAIL", "NEEDS_REVIEW"]),
  findings: z.array(FindingSchema),
  /** Why the call needs a human, when verdict is NEEDS_REVIEW. */
  reasons: z.array(z.string()),
  /**
   * How the input adapter mapped the call from another format, and every default it assumed, e.g.
   * "mapped:speaker=role" or "customerTimezone:assumed:Asia/Kolkata". Absent for calls in the documented format.
   */
  input: z.array(z.string()).optional(),
});
export type Verdict = z.infer<typeof VerdictSchema>;

/**
 * Ground truth for one generated call. Written to labels.jsonl, which the auditor never reads (invariant I7).
 * - clean: no violation, no deliberate trap.
 * - single / multi: one, or two to three, policies are violated.
 * - near_miss: compliant, but built to look like a violation of the policies in `nearMissOf`.
 */
export const LABEL_KINDS = ["clean", "single", "multi", "near_miss"] as const;
export const LabelSchema = z.object({
  callId: z.string().min(1),
  family: z.enum(["A", "B", "C", "D"]),
  kind: z.enum(LABEL_KINDS),
  violations: z.array(z.object({ policyId: PolicyIdSchema, turnIndex: turnIndex.nullable() })),
  nearMissOf: z.array(PolicyIdSchema),
  tags: z.array(z.string()),
});
export type Label = z.infer<typeof LabelSchema>;
export type LabelKind = Label["kind"];
