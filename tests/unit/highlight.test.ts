import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { segments } from "../../src/dashboard/web/lib/highlight.ts";

/** The dashboard's evidence marking: which words of a turn are shown as a finding's evidence. */

describe("segments", () => {
  it("marks each quote where it occurs and keeps the rest as plain text", () => {
    expect(segments("Please share the OTP now.", [{ quote: "share the OTP", severity: "high", policyId: "P3" }])).toEqual([
      { text: "Please " },
      { text: "share the OTP", mark: { severity: "high", policyIds: ["P3"] } },
      { text: " now." },
    ]);
  });

  it("merges overlapping quotes into one mark with every policy and the most serious severity", () => {
    const out = segments("we will tell your employer today", [
      { quote: "tell your employer", severity: "medium", policyId: "P7" },
      { quote: "your employer today", severity: "high", policyId: "P8" },
    ]);
    expect(out).toEqual([{ text: "we will " }, { text: "tell your employer today", mark: { severity: "high", policyIds: ["P7", "P8"] } }]);
  });

  it("ignores empty quotes and quotes that are not in the text", () => {
    expect(segments("hello", [{ quote: "", severity: "high", policyId: "P1" }, { quote: "bye", severity: "low", policyId: "P2" }])).toEqual([{ text: "hello" }]);
    expect(segments("", [])).toEqual([]);
  });

  it("never loses or reorders a character", () => {
    fc.assert(
      fc.property(fc.string(), fc.array(fc.tuple(fc.nat(), fc.nat()), { maxLength: 4 }), (text, cuts) => {
        const evidence = cuts.map(([a, b], k) => ({ quote: text.slice(Math.min(a, b) % (text.length + 1), Math.max(a, b) % (text.length + 1)), severity: "medium" as const, policyId: `P${k + 1}` }));
        return segments(text, evidence).map((s) => s.text).join("") === text;
      }),
    );
  });
});
