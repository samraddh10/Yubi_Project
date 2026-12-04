import { describe, expect, it } from "vitest";
import { CallSchema, FindingSchema, VerdictSchema, isValidTimeZone } from "../../src/types.ts";

const validCall = () => ({
  callId: "c_000001",
  startedAt: "2026-12-04T10:15:00+05:30",
  customerTimezone: "Asia/Kolkata",
  campaign: "collections",
  endedBy: "agent",
  turns: [
    { i: 0, speaker: "agent", text: "Hello, this is an automated assistant.", tStartMs: 0, tEndMs: 3200, asrConfidence: 0.93 },
    { i: 1, speaker: "customer", text: "Yes?", tStartMs: 3500, tEndMs: 4000 },
    { i: 2, speaker: "system", event: "tool_result", name: "verify_identity", result: "success" },
  ],
});

describe("CallSchema", () => {
  it("accepts the documented format and drops unknown fields", () => {
    const parsed = CallSchema.parse({ ...validCall(), extra: "ignored" });
    expect(parsed).toEqual(validCall());
  });

  it.each<[string, (c: ReturnType<typeof validCall>) => unknown]>([
    ["a gap in turn numbering", (c) => ({ ...c, turns: [c.turns[0], { ...c.turns[1], i: 5 }] })],
    ["a turn that ends before it starts", (c) => ({ ...c, turns: [{ ...c.turns[0], tStartMs: 500, tEndMs: 100 }] })],
    ["timings that run backwards", (c) => ({ ...c, turns: [{ ...c.turns[0], tStartMs: 1000 }, { ...c.turns[1], tStartMs: 500, tEndMs: 800 }] })],
    ["a timestamp without an offset", (c) => ({ ...c, startedAt: "2026-12-04T10:15:00" })],
    ["an unknown time zone", (c) => ({ ...c, customerTimezone: "Mars/Olympus" })],
    ["an unknown speaker", (c) => ({ ...c, turns: [{ ...c.turns[0], speaker: "bot" }] })],
    ["no turns", (c) => ({ ...c, turns: [] })],
    ["an unknown campaign", (c) => ({ ...c, campaign: "marketing" })],
    ["ASR confidence above 1", (c) => ({ ...c, turns: [{ ...c.turns[0], asrConfidence: 1.2 }] })],
  ])("rejects %s", (_, mutate) => {
    expect(CallSchema.safeParse(mutate(validCall())).success).toBe(false);
  });
});

describe("FindingSchema and VerdictSchema", () => {
  const finding = { policyId: "P3", severity: "high", turnIndex: 2, quote: "share the OTP", tier: 0, tags: [] };

  it("accept a well-formed verdict", () => {
    expect(VerdictSchema.safeParse({ callId: "c1", verdict: "FAIL", findings: [finding], reasons: [] }).success).toBe(true);
    expect(FindingSchema.safeParse({ ...finding, policyId: "P6", turnIndex: null }).success).toBe(true);
  });

  it("reject unknown policies, tiers and verdicts", () => {
    expect(FindingSchema.safeParse({ ...finding, policyId: "P9" }).success).toBe(false);
    expect(FindingSchema.safeParse({ ...finding, tier: 3 }).success).toBe(false);
    expect(VerdictSchema.safeParse({ callId: "c1", verdict: "MAYBE", findings: [], reasons: [] }).success).toBe(false);
  });
});

describe("isValidTimeZone", () => {
  it("answers the same on repeat calls (answers are cached) and is not fooled by junk", () => {
    for (let k = 0; k < 3; k++) {
      expect(isValidTimeZone("Asia/Kolkata")).toBe(true);
      expect(isValidTimeZone("America/St_Johns")).toBe(true);
      expect(isValidTimeZone("Mars/Olympus_Mons")).toBe(false);
      expect(isValidTimeZone("")).toBe(false);
    }
    // More distinct junk names than the cache holds: answers stay right once it is full.
    for (let k = 0; k < 1500; k++) expect(isValidTimeZone(`Nowhere/Zone_${k}`)).toBe(false);
    expect(isValidTimeZone("Europe/London")).toBe(true);
    expect(isValidTimeZone("Nowhere/Zone_x")).toBe(false);
  });
});
