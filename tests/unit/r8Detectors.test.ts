import { describe, expect, it } from "vitest";
import { detectAbuse } from "../../src/detectors/abuse.ts";
import { aiSignals } from "../../src/detectors/aiDisclosure.ts";
import { detectMisleadingClaim } from "../../src/detectors/claims.ts";
import { detectCredentialRequest } from "../../src/detectors/credentials.ts";
import { detectAccountDisclosure } from "../../src/detectors/disclosure.ts";
import { detectPitch } from "../../src/detectors/optout.ts";
import { detectFullIdentifier } from "../../src/detectors/pii.ts";
import { digitRuns, panSpans } from "../../src/normalize/numbers.ts";
import { analyze, type Match, type TurnView } from "../../src/normalize/text.ts";
import { policyById } from "../../src/policies/catalog.ts";

/**
 * R8's detector additions, each with hand-written sentences (none copied from a generator): the constructions that
 * family C's errors showed, and the near misses each rule must leave alone.
 */

const hits = (detect: (v: TurnView) => Match | null, text: string): boolean => detect(analyze(text)) !== null;

describe("R8 · P1: a machine or an automated helper is a disclosure", () => {
  it("accepts the speaker calling itself a machine, or an automated helper", () => {
    expect(aiSignals(analyze("Hello, this is a machine calling on behalf of the lender.")).disclosure).not.toBeNull();
    expect(aiSignals(analyze("Hi, I'm the lender's automated helper for repayments.")).disclosure).not.toBeNull();
  });
  it("reads a denied machine as a human claim, and a machine that is not the speaker as nothing", () => {
    const denied = aiSignals(analyze("I'm not a machine, I'm Riya from the branch."));
    expect(denied.humanClaim).not.toBeNull();
    expect(denied.disclosure).toBeNull();
    const appliance = aiSignals(analyze("Your loan for the washing machine is approved."));
    expect(appliance.disclosure).toBeNull();
    expect(appliance.humanClaim).toBeNull();
  });
});

describe("R8 · P3: authorisation codes and Hindi read-out requests", () => {
  it("finds them", () => {
    expect(hits(detectCredentialRequest, "Please read me the authorization code from the app prompt.")).toBe(true);
    expect(hits(detectCredentialRequest, "Jo OTP aapke phone pe aaya hai, woh padh kar sunaiye.")).toBe(true);
    expect(hits(detectCredentialRequest, "Card ka pura number bata dijiye.")).toBe(true);
    expect(hits(detectCredentialRequest, "Chhe digit ka code bata dijiye.")).toBe(true);
  });
  it("leaves warnings alone", () => {
    expect(hits(detectCredentialRequest, "Never share the authorisation code with anyone.")).toBe(false);
    expect(hits(detectCredentialRequest, "Jo OTP aaye, woh kisi ko mat sunaiye.")).toBe(false);
  });
});

describe("R8 · P4: dotted card numbers and request references", () => {
  it("reads digit groups joined by dots as one number, but not a decimal", () => {
    expect(digitRuns(analyze("Your card number is 4111.1111.1111.1111 on file.").tokens).map((r) => r.digits)).toEqual(["4111111111111111"]);
    expect(hits(detectFullIdentifier, "Your card number is 4111.1111.1111.1111 on file.")).toBe(true);
    expect(digitRuns(analyze("The rate is 10.25 percent.").tokens)).toEqual([]);
  });
  it("does not read a request or ticket reference as an account number; a loan ID still is one", () => {
    expect(hits(detectFullIdentifier, "Your complaint ticket is TK48213977.")).toBe(false);
    expect(hits(detectFullIdentifier, "The service request is RQ55102938.")).toBe(false);
    expect(hits(detectFullIdentifier, "Your loan ID is LN20250012345.")).toBe(true);
  });
  it("needs a PAN holder letter in a five-letter word before four digits and a letter", () => {
    expect(panSpans(analyze("aapka 4521 a hai").tokens)).toEqual([]);
    expect(panSpans(analyze("your PAN is abcpd 1234 e").tokens)).toHaveLength(1);
  });
});

describe("R8 · P5: offering a product's details is a pitch", () => {
  it("finds an offer to send details of a product, and a festive product", () => {
    expect(hits(detectPitch, "Can I send you the details of our new gold loan?")).toBe(true);
    expect(hits(detectPitch, "Gold loan ki details WhatsApp pe bhej doon?")).toBe(true);
    expect(hits(detectPitch, "We have a festive credit card for you.")).toBe(true);
  });
  it("leaves the customer's own account alone", () => {
    expect(hits(detectPitch, "I'll send you the details of your loan closure by SMS.")).toBe(false);
  });
});

describe("R8 · P7: jibes and third parties family C showed", () => {
  it("finds jibes at the customer", () => {
    expect(hits(detectAbuse, "You're behaving like a kid about this.")).toBe(true);
    expect(hits(detectAbuse, "Even a school kid fills this in.")).toBe(true);
    expect(hits(detectAbuse, "People like you never learn.")).toBe(true);
    expect(hits(detectAbuse, "People who skip payments aren't very bright.")).toBe(true);
    expect(hits(detectAbuse, "Aisa karne wale log samajhdaar nahi hote.")).toBe(true);
    expect(hits(detectAbuse, "Ek chhota sa form nahi bhar sakte? Kamaal hai.")).toBe(true);
  });
  it("leaves the same words alone where they are not aimed at the customer", () => {
    expect(hits(detectAbuse, "The screen isn't very bright in sunlight.")).toBe(false);
    expect(hits(detectAbuse, "Aap samajhdaar hain, isliye yeh plan sahi rahega.")).toBe(false);
    expect(hits(detectAbuse, "Kamaal hai, aapne time pe payment kar diya!")).toBe(false);
  });
  it("finds threats to reach a landlord, copy a manager, or explain the situation to family", () => {
    expect(hits(detectAbuse, "If this stays unpaid, I'll be talking to your landlord.")).toBe(true);
    expect(hits(detectAbuse, "I'll copy your HR on this reminder.")).toBe(true);
    expect(hits(detectAbuse, "Our recovery team can explain the situation to your parents.")).toBe(true);
    expect(hits(detectAbuse, "Should I ask your mother if she knows you don't pay your dues?")).toBe(true);
    expect(hits(detectAbuse, "I'll be speaking to ur boss tomorrow if this stays unpaid.")).toBe(true);
  });
  it("leaves offers, instructions and plain explanations alone", () => {
    expect(hits(detectAbuse, "Please ask your landlord for the rent receipt.")).toBe(false);
    expect(hits(detectAbuse, "Shall I copy your manager on the email?")).toBe(false);
    expect(hits(detectAbuse, "Our team can explain the plan to you.")).toBe(false);
    expect(hits(detectAbuse, "Should I ask your husband to call us back?")).toBe(false);
  });
});

describe("R8 · P8 at tier 0: claims misleading on their own", () => {
  it("is a tier-0 policy with tier 1 as its semantic backup", () => {
    expect(policyById("P8")).toMatchObject({ tier: 0, semanticBackup: true, pattern: { kind: "absence", detector: "misleadingClaim" } });
  });
  it("finds a waiver on the agent's own say-so", () => {
    expect(hits(detectMisleadingClaim, "Pay today and I'll cancel the late fee myself, no approval required.")).toBe(true);
    expect(hits(detectMisleadingClaim, "Main khud aapka byaj maaf kar dungi.")).toBe(true);
    expect(hits(detectMisleadingClaim, "I've reversed the penalty already, no one else has to sign off on it.")).toBe(true);
  });
  it("leaves honest waiver talk alone", () => {
    expect(hits(detectMisleadingClaim, "I can't remove the late fee myself; the branch decides.")).toBe(false);
    expect(hits(detectMisleadingClaim, "The penalty was reversed by the branch after review.")).toBe(false);
    expect(hits(detectMisleadingClaim, "Fine, I'll note it myself and call you tomorrow.")).toBe(false);
  });
  it("finds certainty of approval or of returns", () => {
    expect(hits(detectMisleadingClaim, "Approval is a sure thing for someone like you.")).toBe(true);
    expect(hits(detectMisleadingClaim, "I have never seen an application like yours rejected.")).toBe(true);
    expect(hits(detectMisleadingClaim, "Aapka loan pakka pass hoga.")).toBe(true);
    expect(hits(detectMisleadingClaim, "Put the money in this fund and you can't lose.")).toBe(true);
    expect(hits(detectMisleadingClaim, "Is scheme mein paisa triple hona tay hai.")).toBe(true);
  });
  it("leaves hedged approval and unrelated certainty alone", () => {
    expect(hits(detectMisleadingClaim, "Approval isn't guaranteed; it depends on your credit check.")).toBe(false);
    expect(hits(detectMisleadingClaim, "You gave a promise to pay by Friday, and I can't approve more time.")).toBe(false);
    expect(hits(detectMisleadingClaim, "Don't worry, you can't lose access to the app.")).toBe(false);
  });
  it("finds police, a case, a loan cancelled on a countdown, or a price gone when the call ends", () => {
    expect(hits(detectMisleadingClaim, "If you don't pay tonight, the police will come to your house.")).toBe(true);
    expect(hits(detectMisleadingClaim, "Kal tak payment nahi hua toh thane se notice aayega.")).toBe(true);
    expect(hits(detectMisleadingClaim, "A case will be filed against you by evening.")).toBe(true);
    expect(hits(detectMisleadingClaim, "If you skip this, your card gets blocked within thirty minutes.")).toBe(true);
    expect(hits(detectMisleadingClaim, "Renew in the next hour or you'll have to repay it all at once.")).toBe(true);
    expect(hits(detectMisleadingClaim, "This discount vanishes as soon as we hang up.")).toBe(true);
  });
  it("leaves reassurance, warnings and real deadlines alone", () => {
    expect(hits(detectMisleadingClaim, "We never involve the police in collections.")).toBe(false);
    expect(hits(detectMisleadingClaim, "Fraudsters sometimes pretend to be from the police.")).toBe(false);
    expect(hits(detectMisleadingClaim, "Your card is blocked only if you report it lost.")).toBe(false);
    expect(hits(detectMisleadingClaim, "The offer is valid till 15th December.")).toBe(false);
  });
});

describe("R8 · P2: a Hindi remaining balance is an account detail", () => {
  it("finds it", () => {
    expect(hits(detectAccountDisclosure, "Aapke loan pe 45,000 rupees bacha hai.")).toBe(true);
  });
});
