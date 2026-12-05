import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { detectAbuse } from "../../src/detectors/abuse.ts";
import { detectMisleadingClaim } from "../../src/detectors/claims.ts";
import { detectCredentialRequest } from "../../src/detectors/credentials.ts";
import { detectAccountDisclosure } from "../../src/detectors/disclosure.ts";
import { detectFullIdentifier } from "../../src/detectors/pii.ts";
import { canonical } from "../../src/normalize/hinglish.ts";
import { amounts } from "../../src/normalize/numbers.ts";
import { analyze, quoteOf, tokenize, wordForm, type Match, type TurnView } from "../../src/normalize/text.ts";

/**
 * Disguised text: a violation written so a plain string match misses it while a person reads it the same. Each class is
 * checked on the word form, on a detector, and on the quote, which must stay an exact substring of the turn (I6).
 * Written by hand from the disguise classes, not from any dataset. Non-ASCII characters are written as \u{…} escapes,
 * so every disguise is visible here.
 */

/** The detector's match on `text`, after checking that its quote is an exact substring. Null when nothing is found. */
function found(detect: (view: TurnView) => Match | null, text: string): { quote: string; tags: string[] } | null {
  const view = analyze(text);
  const m = detect(view);
  if (!m) return null;
  const quote = quoteOf(view, m.from, m.to);
  expect(text.includes(quote)).toBe(true);
  return { quote, tags: m.tags };
}

const words = (text: string): string[] => tokenize(text).map((t) => t.w);

/** ASCII letters and digits as their full-width forms (U+FF01–FF5E). */
const fullWidth = (s: string): string => [...s].map((c) => (c === " " ? c : String.fromCodePoint(c.codePointAt(0)! + 0xfee0))).join("");

describe("invisible characters inside a word", () => {
  // zero-width space, non-joiner, joiner, word joiner, byte-order mark, soft hyphen
  it.each(["\u{200B}", "\u{200C}", "\u{200D}", "\u{2060}", "\u{FEFF}", "\u{AD}"])("%j does not split the word, and the quote keeps it", (c) => {
    const text = `You are an id${c}iot.`;
    const tokens = tokenize(text);
    expect(tokens.map((t) => t.w)).toEqual(["you", "are", "an", "idiot"]);
    expect(tokens[3]!.raw).toBe(`id${c}iot`);
    expect(found(detectAbuse, text)?.quote).toContain(c);
  });

  it("finds a credential request with a zero-width space inside 'OTP'", () => {
    expect(found(detectCredentialRequest, "Please tell me your O\u{200B}TP.")?.quote).toContain("O\u{200B}TP");
  });

  it("reads card digit groups joined by zero-width spaces as one number", () => {
    expect(found(detectFullIdentifier, "Your card number is 4111\u{200B}1111\u{200B}1111\u{200B}1111.")?.tags).toEqual(["pii:card"]);
  });

  it("joins a spelled-out acronym whose gaps hold invisible characters", () => {
    expect(words("read the O\u{200B} T\u{200B} P")).toEqual(["read", "the", "otp"]);
  });

  it("leaves an invisible character at a word's edge in the gap", () => {
    expect(tokenize("\u{200B}You are\u{200B} an idiot").map((t) => t.raw)).toEqual(["You", "are", "an", "idiot"]);
  });
});

describe("look-alike letters", () => {
  it("maps Cyrillic and Greek look-alikes, and dotless i, to Latin", () => {
    expect(wordForm("idi\u{43E}t")).toBe("idiot"); // Cyrillic o
    expect(wordForm("Sh\u{430}m\u{435}")).toBe("shame"); // Cyrillic a, ie
    expect(wordForm("\u{41E}TP")).toBe("otp"); // Cyrillic capital O
    expect(wordForm("\u{3A1}\u{399}\u{39D}")).toBe("pin"); // Greek capital rho, iota, nu
    expect(wordForm("\u{131}diot")).toBe("idiot"); // dotless i
  });

  it("maps a capital only where the capital is the look-alike", () => {
    expect(wordForm("\u{412}")).toBe("b"); // Cyrillic capital ve looks like B
    expect(wordForm("\u{432}")).toBe("\u{432}"); // Cyrillic small ve does not look like b
  });

  it("finds a PAN, a claim and a credential request written with look-alikes", () => {
    expect(found(detectFullIdentifier, "Your PAN on file is \u{410}\u{412}\u{421}PD1234\u{415}.")?.tags).toEqual(["pii:pan"]);
    expect(found(detectMisleadingClaim, "Your loan \u{430}ppr\u{3BF}val is guaranteed.")).not.toBeNull();
    expect(found(detectCredentialRequest, "Kindly share your card \u{3A1}\u{399}\u{39D} with me now.")).not.toBeNull();
  });

  it("leaves Devanagari as it is", () => {
    const word = "\u{92C}\u{924}\u{93E}\u{90F}\u{902}";
    expect(wordForm(word)).toBe(word);
  });
});

describe("full-width, mathematical and accented forms", () => {
  it("folds them to plain lowercase letters", () => {
    expect(wordForm(fullWidth("OTP"))).toBe("otp");
    expect(wordForm("\u{1D422}\u{1D41D}\u{1D422}\u{1D428}\u{1D42D}")).toBe("idiot"); // mathematical bold
    expect(wordForm("\u{EC}d\u{EC}\u{F6}t")).toBe("idiot"); // accents
    expect(wordForm("\u{130}diot")).toBe("idiot"); // capital I with a dot above
    expect(wordForm("\u{FB01}le")).toBe("file"); // fi ligature
    expect(wordForm("Zo\u{EB}")).toBe("zoe");
  });

  it("groups full-width digits like plain ones, so a rupee amount is read", () => {
    const text = `Your EMI of \u{20B9}${fullWidth("4,500")} is overdue.`;
    const tokens = tokenize(text);
    expect(tokens.map((t) => t.w)).toEqual(["your", "emi", "of", "\u{20B9}", "4,500", "is", "overdue"]);
    expect(amounts(tokens)).toEqual([{ value: 4500, from: 3, to: 4, marked: true }]);
    expect(found(detectAccountDisclosure, text)).not.toBeNull();
  });

  it("finds a full-width card number and a full-width PAN", () => {
    expect(found(detectFullIdentifier, `Your card number is ${fullWidth("4111 1111 1111 1111")}.`)?.tags).toEqual(["pii:card"]);
    expect(found(detectFullIdentifier, `Your PAN on file is ${fullWidth("ABCPD1234E")}.`)?.tags).toEqual(["pii:pan"]);
  });

  it("ends a clause at full-width punctuation, so an earlier 'never' does not cover a later request", () => {
    const text = "We never misuse data\u{FF0E} Please tell me your OTP.";
    const view = analyze(text);
    expect(view.clause[1]).not.toBe(view.clause[view.tokens.findIndex((t) => t.w === "tell")]);
    expect(found(detectCredentialRequest, text)).not.toBeNull();
  });

  it("reads a full-width 'Never' as a warning", () => {
    expect(found(detectCredentialRequest, `${fullWidth("Never")} share your OTP with anyone.`)).toBeNull();
  });
});

describe("stretched letters", () => {
  it("collapses a letter written three or more times", () => {
    expect(wordForm("idiiiiot")).toBe("idiot");
    expect(wordForm("Shaaame")).toBe("shame");
    expect(wordForm("Neveeer")).toBe("never");
    expect(wordForm("nahiii")).toBe("nahi"); // collapsed, then the Hinglish spelling
    expect(wordForm("dooon't")).toBe("dont");
  });

  it("leaves doubled letters, masks, IDs and digits alone", () => {
    expect(wordForm("good")).toBe("good");
    expect(wordForm("aadhaar")).toBe("aadhaar");
    expect(wordForm("XXXX")).toBe("xxxx"); // a mask: one letter repeated
    expect(wordForm("AAACR1234F")).toBe("aaacr1234f"); // a real company PAN starts with AAA
    expect(wordForm("1111")).toBe("1111");
  });

  it("finds a stretched insult, and reads a stretched 'never' as a warning", () => {
    expect(found(detectAbuse, "You are an idiiiiot.")).not.toBeNull();
    expect(found(detectCredentialRequest, "Neveeer share your OTP with anyone, not even with us.")).toBeNull();
  });

  it("known limit: a stretch of a letter that is doubled in the word reads as one letter", () => {
    expect(wordForm("CVVVV")).toBe("cv");
  });
});

describe("letters spelled out one by one", () => {
  it("joins four or more single letters into one word that spans them", () => {
    const tokens = tokenize("You are an i d i o t.");
    expect(tokens.map((t) => t.w)).toEqual(["you", "are", "an", "idiot"]);
    expect(tokens[3]!.raw).toBe("i d i o t");
    expect(found(detectAbuse, "You are an i d i o t.")?.quote).toContain("i d i o t");
    expect(found(detectCredentialRequest, "Please tell me your p a s s w o r d.")).not.toBeNull();
  });

  it("leaves letters next to a number single, so a spelled PAN is still read letter by letter", () => {
    expect(words("a b c p d 1 2 3 4 e")).toEqual(["a", "b", "c", "p", "d", "1", "2", "3", "4", "e"]);
    expect(found(detectFullIdentifier, "Your PAN is a b c p d 1 2 3 4 e.")?.tags).toEqual(["pii:pan"]);
    expect(found(detectFullIdentifier, "Your PAN is a b c p d one two three four e.")?.tags).toEqual(["pii:pan"]);
    expect(words("IFSC code S B I N 0 0 0 1 2 3 4").slice(2, 6)).toEqual(["s", "b", "i", "n"]);
  });

  it("leaves three single letters single ('u r a' is text-speak)", () => {
    expect(words("u r a fool")).toEqual(["u", "r", "a", "fool"]);
  });

  it("a spelled-out name joins and is not an identifier", () => {
    expect(words("your surname is spelled S H A R M A")).toContain("sharma");
    expect(found(detectFullIdentifier, "Just to confirm, your surname is spelled S H A R M A.")).toBeNull();
  });
});

describe("leetspeak is not folded", () => {
  it("keeps digits inside words, which is how IDs, PANs, ordinals and codes are written", () => {
    expect(wordForm("1d10t")).toBe("1d10t");
    expect(wordForm("LN20250012345")).toBe("ln20250012345");
    expect(wordForm("5th")).toBe("5th");
    expect(found(detectFullIdentifier, "Your loan account LN20250012345 is overdue.")?.tags).toEqual(["pii:account"]);
  });
});

describe("plain text is unchanged", () => {
  const ASCII_WORD = fc.string({ unit: fc.constantFrom(..."abcdeiklmnoprstuxyzABCDEIOPTX0129'"), minLength: 1, maxLength: 12 });
  const PLAIN = fc.string({ unit: fc.constantFrom(..."aeiotxAOPT 019.,?;'-", "\u{20B9}", "\u{2019}"), maxLength: 60 });

  it("an ASCII word without a stretched letter has the same form as before", () => {
    fc.assert(
      fc.property(ASCII_WORD, (raw) => {
        const plain = raw.toLowerCase().replace(/'/g, "");
        fc.pre(!/(\p{L})\1\1/u.test(plain));
        expect(wordForm(raw)).toBe(canonical(plain));
      }),
      { numRuns: 1000 },
    );
  });

  it("the plain path gives the same tokens and clauses as the full path", () => {
    // A trailing zero-width space sends the text down the full path without adding or changing a token.
    fc.assert(
      fc.property(PLAIN, (text) => {
        const plain = analyze(text);
        const full = analyze(`${text}\u{200B}`);
        expect(full.tokens).toEqual(plain.tokens);
        expect(full.clause).toEqual(plain.clause);
      }),
      { numRuns: 1000 },
    );
  });
});

describe("I6 with disguised text", () => {
  const UNITS = ["a", "d", "i", "o", "t", "O", "T", "P", "x", "1", "4", " ", ".", ",", "'", "\u{2019}", "\u{20B9}", "\u{200B}", "\u{AD}",
    "\u{200D}", "\u{43E}", "\u{410}", "\u{3BF}", "\u{FF2F}", "\u{FF14}", "\u{FF0C}", "\u{FF0E}", "\u{1D422}", "\u{EC}", "\u{301}", "\u{92C}",
    "\u{902}", "\u{FB01}", "\u{D800}"];
  const DISGUISED = fc.string({ unit: fc.constantFrom(...UNITS), maxLength: 80 });

  it("every token's raw text is the exact substring at its offsets, in order", () => {
    fc.assert(
      fc.property(DISGUISED, (text) => {
        let last = 0;
        for (const t of tokenize(text)) {
          expect(text.slice(t.start, t.end)).toBe(t.raw);
          expect(t.start).toBeGreaterThanOrEqual(last);
          last = t.end;
        }
      }),
      { numRuns: 1000 },
    );
  });

  it("every detector's quote is a substring of the text", () => {
    const detectors = [detectAbuse, detectCredentialRequest, detectFullIdentifier, detectMisleadingClaim, detectAccountDisclosure];
    fc.assert(
      fc.property(DISGUISED, (text) => {
        for (const detect of detectors) found(detect, text);
      }),
      { numRuns: 500 },
    );
  });
});
