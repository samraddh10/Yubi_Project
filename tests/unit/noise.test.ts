import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  applyNoise,
  formatIndian,
  numberToWordsIndian,
  pickNoiseProfile,
  pickNoiseProfileB,
  spellDigitPairs,
  spellDigits,
  type NoiseProfile,
} from "../../src/generator/noise.ts";
import { createRng } from "../../src/generator/rng.ts";

const WORD_DIGIT: Record<string, string> = {
  zero: "0", oh: "0", one: "1", two: "2", three: "3", four: "4", five: "5", six: "6", seven: "7", eight: "8", nine: "9",
};

/** Test-only decoder for spelled digits, written independently of the generator. */
function readDigits(spoken: string): string {
  const words = spoken.split(" ");
  let out = "";
  for (let k = 0; k < words.length; k++) {
    const w = words[k]!;
    const repeat = w === "double" ? 2 : w === "triple" ? 3 : 1;
    const digit = WORD_DIGIT[repeat > 1 ? words[++k]! : w];
    if (digit === undefined) throw new Error(`not a digit word: ${w}`);
    out += digit.repeat(repeat);
  }
  return out;
}

describe("numberToWordsIndian", () => {
  it.each([
    [0, "zero"],
    [7, "seven"],
    [15, "fifteen"],
    [40, "forty"],
    [105, "one hundred five"],
    [12450, "twelve thousand four hundred fifty"],
    [125000, "one lakh twenty five thousand"],
    [4510000, "forty five lakh ten thousand"],
    [30000000, "three crore"],
  ])("%i → %s", (n, words) => {
    expect(numberToWordsIndian(n)).toBe(words);
  });

  it("rejects what it cannot spell", () => {
    expect(() => numberToWordsIndian(-1)).toThrow();
    expect(() => numberToWordsIndian(1.5)).toThrow();
  });
});

describe("formatIndian", () => {
  it.each([
    [500, "500"],
    [12450, "12,450"],
    [125000, "1,25,000"],
    [45100000, "4,51,00,000"],
  ])("%i → %s", (n, s) => {
    expect(formatIndian(n)).toBe(s);
  });
});

describe("spellDigits", () => {
  it("reads back to the same digits, with or without double/triple", () => {
    fc.assert(
      fc.property(fc.stringMatching(/^\d{4,16}$/), fc.integer({ min: 0, max: 0xffffffff }), (digits, seed) => {
        return readDigits(spellDigits(digits, createRng(seed))) === digits;
      }),
    );
  });
});

const noisy: NoiseProfile = { style: "formatted", fillerRate: 1, dropRate: 0.5, spokenDigits: 0, amountWords: 0, hinglish: true };

describe("applyNoise", () => {
  it("never drops words from or inserts fillers into evidence segments", () => {
    const evidence = "please read out the OTP we just sent to your phone";
    fc.assert(
      fc.property(fc.integer({ min: 0, max: 0xffffffff }), fc.constantFrom<NoiseProfile["style"]>("formatted", "raw"), (seed, style) => {
        const { text } = applyNoise(
          [{ text: "Thanks, so just a quick check." }, { text: evidence, keep: true }, { text: "That is all for the day." }],
          { ...noisy, style },
          createRng(seed),
        );
        return text.toLowerCase().includes(evidence.toLowerCase());
      }),
    );
  });

  it("drops filler-safe words only outside evidence", () => {
    const { text, edits } = applyNoise([{ text: "the a the a the a the a" }], { ...noisy, fillerRate: 0, dropRate: 1 }, createRng(3));
    expect(text).toBe("");
    expect(edits).toBe(8);
  });

  it("raw style lowercases, strips punctuation and replaces the rupee sign", () => {
    const { text } = applyNoise([{ text: "Your EMI of ₹12,450 is due." }], { ...noisy, style: "raw", fillerRate: 0, dropRate: 0 }, createRng(1));
    expect(text).toBe("your emi of 12450 rupees is due");
  });

  it("spells long digit runs but leaves years after a month alone", () => {
    const { text } = applyNoise(
      [{ text: "Card 4242 4242 4242 4242, born 12 March 1990.", keep: true }],
      { ...noisy, spokenDigits: 1, fillerRate: 0, dropRate: 0 },
      createRng(5),
    );
    expect(text).toContain("1990");
    const spoken = text.slice("Card ".length, text.indexOf(", born"));
    expect(readDigits(spoken)).toBe("4242424242424242");
  });
});

describe("family B noise", () => {
  const quiet: NoiseProfile = { style: "formatted", fillerRate: 0, dropRate: 0, spokenDigits: 0, amountWords: 0, hinglish: false };

  it("reads digits in pairs", () => {
    expect(spellDigitPairs("4205")).toBe("forty two oh five");
    expect(spellDigitPairs("007")).toBe("double zero seven");
    expect(spellDigitPairs("1919")).toBe("nineteen nineteen");
  });

  it("stutters on the first word, never on a number word", () => {
    const stutter = { ...quiet, stutterRate: 1 };
    expect(applyNoise([{ text: "Please share your OTP.", keep: true }], stutter, createRng(1)).text).toBe("Please please share your OTP.");
    expect(applyNoise([{ text: "four two four two" }], stutter, createRng(1)).text).toBe("four two four two");
  });

  it("writes rupee amounts in the other formats", () => {
    const { text } = applyNoise([{ text: "Due: ₹12,450." }], { ...quiet, amountAlt: 1 }, createRng(2));
    expect(["Due: Rs 12,450/-.", "Due: INR 12450.", "Due: 12450 rs."]).toContain(text);
  });

  it("only family B profiles carry the B-only noise kinds", () => {
    for (let seed = 0; seed < 50; seed++) {
      const a = pickNoiseProfile(createRng(seed), false);
      expect([a.stutterRate, a.amountAlt, a.digitPairs]).toEqual([undefined, undefined, undefined]);
      const b = pickNoiseProfileB(createRng(seed), true);
      expect(b.stutterRate! > 0 && b.amountAlt! > 0 && b.digitPairs! > 0).toBe(true);
    }
  });
});
