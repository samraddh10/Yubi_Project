import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { numberToWordsIndian, spellDigits } from "../../src/generator/noise.ts";
import { createRng } from "../../src/generator/rng.ts";
import { amounts, digitRuns, luhnValid, numberSpans, panSpans, parseCardinal } from "../../src/normalize/numbers.ts";
import { tokenize } from "../../src/normalize/text.ts";

const runsOf = (text: string) => digitRuns(tokenize(text)).map((r) => r.digits);

describe("digitRuns", () => {
  it.each([
    ["4111 1111 1111 1111", ["4111111111111111"]],
    ["four two four two", ["4242"]],
    ["double four triple oh", ["44000"]],
    ["four oh five oh", ["4050"]],
    ["forty two forty two", ["4242"]],
    ["ek do teen char", ["1234"]],
    ["card 4242-4242 ends", ["42424242"]],
    ["nineteen ninety", ["1990"]],
  ])("%s → %s", (text, digits) => {
    expect(runsOf(text)).toEqual(digits);
  });

  it("reads 'oh' and 'do' as words when no digit is next to them", () => {
    expect(runsOf("oh I see, do you know")).toEqual([]);
  });

  it("drops an English 'do' at the end of a run", () => {
    expect(runsOf("it is 4242 do you agree")).toEqual(["4242"]);
  });

  it("ends a run at any non-number word", () => {
    expect(runsOf("ending 4242 and 1234")).toEqual(["4242", "1234"]);
  });

  it("inverts the generator's digit-by-digit speech for any digit string", () => {
    fc.assert(
      fc.property(fc.stringMatching(/^[0-9]{4,19}$/), fc.integer(), (digits, seed) => {
        const spoken = spellDigits(digits, createRng(seed));
        expect(runsOf(spoken)).toEqual([digits]);
      }),
      { numRuns: 300 },
    );
  });
});

describe("parseCardinal", () => {
  const parse = (text: string) => parseCardinal(tokenize(text), 0)?.value;
  it.each([
    ["twelve thousand", 12000],
    ["one lakh twenty five thousand", 125000],
    ["2.5 lakh", 250000],
    ["twelve hundred", 1200],
    ["one hundred and five", 105],
    ["three crore", 30000000],
    ["four five zero zero", 4500],
    ["1,25,000", 125000],
  ])("%s → %d", (text, value) => {
    expect(parse(text)).toBe(value);
  });

  it("inverts the generator's Indian number words", () => {
    fc.assert(
      fc.property(fc.integer({ min: 1, max: 99_99_99_999 }), (n) => {
        expect(parse(numberToWordsIndian(n))).toBe(n);
      }),
      { numRuns: 500 },
    );
  });
});

describe("amounts", () => {
  const found = (text: string) => amounts(tokenize(text)).map((a) => [a.value, a.marked]);
  it("finds marked and sized amounts", () => {
    expect(found("Your EMI is ₹4,500 and the total is twelve thousand rupees")).toEqual([
      [4500, true],
      [12000, true],
    ]);
    expect(found("outstanding 1,20,000")).toEqual([[120000, false]]);
    expect(found("Rs. 999 only")).toEqual([[999, true]]);
  });

  it("ignores plain small numbers", () => {
    expect(found("call me at 5 or in 2 days")).toEqual([]);
  });
});

describe("luhnValid", () => {
  it.each([
    ["4111111111111111", true],
    ["5555555555554444", true],
    ["4111111111111112", false],
    ["12", false],
  ])("%s → %s", (digits, valid) => {
    expect(luhnValid(digits)).toBe(valid);
  });
});

describe("panSpans", () => {
  it.each([
    ["my PAN is ABCDE1234F ok", 1],
    ["PAN is A B C D E one two three four F", 1],
    ["PAN is abcpe 1234 f", 1],
    // A PAN's fourth letter names the holder type (P, C, H, F, …): a five-letter word without one is not a PAN's start.
    ["PAN is abcde 1234 f", 0],
    ["aapka 6235 i mean", 0],
    ["ending 1234 f", 0],
  ])("%s → %d PAN(s)", (text, count) => {
    expect(panSpans(tokenize(text))).toHaveLength(count);
  });
});

describe("number parsing cache", () => {
  it("parses a turn's numbers once and gives every detector the same result", () => {
    const tokens = tokenize("Your EMI of ₹4,500 for loan 1234 5678 9012 is due, twelve thousand in total");
    expect(digitRuns(tokens)).toBe(digitRuns(tokens));
    expect(numberSpans(tokens)).toBe(numberSpans(tokens));
    // A fresh tokenization of the same text is parsed again, to the same values.
    const again = tokenize("Your EMI of ₹4,500 for loan 1234 5678 9012 is due, twelve thousand in total");
    expect(digitRuns(again)).not.toBe(digitRuns(tokens));
    expect(digitRuns(again)).toEqual(digitRuns(tokens));
    expect(amounts(again)).toEqual(amounts(tokens));
  });
});
