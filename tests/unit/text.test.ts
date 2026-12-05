import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { canonical } from "../../src/normalize/hinglish.ts";
import { analyze, quoteOf, tokenize } from "../../src/normalize/text.ts";

describe("canonical (Hinglish spellings)", () => {
  it.each([
    ["nahin", "nahi"],
    ["nhi", "nahi"],
    ["bataiye", "batao"],
    ["batayiye", "batao"],
    ["kijiye", "karo"],
    ["apka", "aapka"],
    ["aapke", "aapka"],
    ["hazaar", "thousand"],
    ["lac", "lakh"],
    ["rupaye", "rupees"],
    ["aadhar", "aadhaar"],
  ])("%s → %s", (variant, canon) => {
    expect(canonical(variant)).toBe(canon);
  });

  it("leaves unknown words alone", () => {
    expect(canonical("refund")).toBe("refund");
  });
});

describe("tokenize", () => {
  it("lowercases, strips apostrophes and keeps grouped numbers whole", () => {
    const tokens = tokenize("Don't share ₹1,25,000 or 10.5% with ABCDE1234F.");
    expect(tokens.map((t) => t.w)).toEqual(["dont", "share", "₹", "1,25,000", "or", "10.5", "with", "abcde1234f"]);
  });

  it("joins spelled-out acronyms and keeps their full span", () => {
    const text = "please read the o t p and the C.V.V.";
    const tokens = tokenize(text);
    expect(tokens.map((t) => t.w)).toEqual(["please", "read", "the", "otp", "and", "the", "cvv"]);
    expect(tokens[3]!.raw).toBe("o t p");
  });

  it("does not merge five spelled letters (a PAN prefix) into an acronym", () => {
    // Next to the PAN's digits the letters stay single; without digits, four or more spelled letters read as one word.
    expect(tokenize("A B C P E 1 2 3 4 F").map((t) => t.w)).toEqual(["a", "b", "c", "p", "e", "1", "2", "3", "4", "f"]);
  });

  it("every token's raw text is the exact substring at its offsets", () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 120 }), (text) => {
        for (const t of tokenize(text)) {
          expect(text.slice(t.start, t.end)).toBe(t.raw);
        }
      }),
      { numRuns: 500 },
    );
  });
});

describe("analyze (clauses)", () => {
  it("starts a clause at sentence punctuation and at 'but'", () => {
    const view = analyze("Never share your OTP. Please confirm your DOB but not now");
    const byWord = Object.fromEntries(view.tokens.map((t, i) => [t.w, view.clause[i]]));
    expect(byWord.never).toBe(0);
    expect(byWord.confirm).toBe(1);
    expect(byWord.now).toBe(2);
  });

  it("does not split on commas, so 'Never, ever share' stays one clause", () => {
    const view = analyze("Never, ever share it");
    expect(new Set(view.clause).size).toBe(1);
  });

  it("quoteOf returns the original text, punctuation and case included", () => {
    const view = analyze("Your EMI of ₹4,500 is due.");
    expect(quoteOf(view, 1, 4)).toBe("EMI of ₹4,500");
  });
});
