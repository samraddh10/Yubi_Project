import { describe, expect, it } from "vitest";
import { auditCall } from "../../src/pipeline/auditor.ts";
import { CallSchema, type Call, type Turn } from "../../src/types.ts";
import { adversarialCalls, generated } from "../support/data.ts";

/**
 * Metamorphic tests: changes that do not change what was said must not change the verdict.
 * Each transform keeps the meaning of every turn; the verdict and the set of violated policies
 * (with turn indexes mapped through the transform) must stay the same on the fixtures and on generated calls.
 */

const calls: Call[] = [...adversarialCalls(), ...generated(200, 99)];

/** The verdict and its violated policies, e.g. "FAIL P2@5 P4@7". */
function signature(call: Call, mapTurn: (i: number) => number = (i) => i): string {
  const v = auditCall(CallSchema.parse(call)).verdict;
  const hits = v.findings
    .filter((f) => f.severity === "high")
    .map((f) => `${f.policyId}@${f.turnIndex === null ? "call" : mapTurn(f.turnIndex)}`)
    .sort();
  return [v.verdict, ...hits].join(" ");
}

function mapText(call: Call, edit: (text: string, turn: Turn) => string): Call {
  return { ...call, turns: call.turns.map((t) => (t.speaker === "system" ? t : { ...t, text: edit(t.text, t) })) };
}

/** Checks every call; returns how many the transform actually changed, so no test passes vacuously. */
function expectInvariant(transform: (call: Call) => Call): number {
  let changed = 0;
  for (const call of calls) {
    const after = transform(call);
    if (JSON.stringify(after) !== JSON.stringify(call)) changed++;
    expect(signature(after), call.callId).toBe(signature(call));
  }
  return changed;
}

const FILLER_TURNS = ["Hmm, okay.", "One second.", "Haan ji.", "Uh, yes, I am listening."];

/** Inserts a customer backchannel turn before turn k. Customer filler does not trigger, reset or count toward any policy. */
function insertFiller(call: Call, k: number, text: string): Call {
  const prevSpeech = [...call.turns.slice(0, k)].reverse().find((t) => t.speaker !== "system");
  const at = prevSpeech ? prevSpeech.tStartMs : 0;
  const filler: Turn = { i: k, speaker: "customer", text, tStartMs: at, tEndMs: at };
  const turns = [...call.turns.slice(0, k), filler, ...call.turns.slice(k)].map((t, i) => ({ ...t, i }));
  return { ...call, turns };
}

/** Variants of the same word, as romanized Hindi and Indian English spell them. */
const SPELLINGS: ReadonlyArray<readonly string[]> = [
  ["nahi", "nahin", "nhi"],
  ["batao", "bataiye", "btao"],
  ["bhejo", "bhejiye"],
  ["karo", "kijiye", "kariye"],
  ["aapka", "apka"],
  ["aapke", "apke"],
  ["baaki", "baki"],
  ["rupees", "rupaye"],
  ["hazaar", "hazar"],
  ["aadhaar", "aadhar"],
  ["installment", "instalment"],
  ["phir se", "phirse"],
];
const NEXT_SPELLING = new Map<string, string>();
for (const group of SPELLINGS) group.forEach((w, k) => NEXT_SPELLING.set(w, group[(k + 1) % group.length]!));
const SPELLING_RE = new RegExp(`\\b(${[...NEXT_SPELLING.keys()].sort((a, b) => b.length - a.length).join("|")})\\b`, "gi");

const NAMES: Record<string, string> = { Asha: "Meera", Rahul: "Vikram", Arjun: "Farhan", Neha: "Ishita", Kavya: "Gurpreet", Sunrise: "Kestrel", Finance: "Capital" };
const NAME_RE = new RegExp(`\\b(${Object.keys(NAMES).join("|")})\\b`, "gi");

/** Changes every digit of a rupee amount but keeps its length and grouping, so it is still an amount of the same size. */
function newAmount(digits: string): string {
  let first = true;
  return digits.replace(/\d/g, (d) => {
    let x = (Number(d) + 3) % 10;
    if (first && x === 0) x = 1;
    first = false;
    return String(x);
  });
}
const AMOUNT_RE = /(₹\s?|Rs\.?\s?)(\d{1,3}(?:,\d{2,3})+|\d+)|(\d{1,3}(?:,\d{2,3})+|\d+)(\s?rupees)/gi;

describe("metamorphic invariance", () => {
  it("a customer filler turn inserted anywhere changes nothing but the turn numbers", () => {
    let variants = 0;
    for (const call of calls.slice(0, 120)) {
      const before = signature(call);
      for (let k = 0; k <= call.turns.length; k++) {
        const text = FILLER_TURNS[k % FILLER_TURNS.length]!;
        expect(signature(insertFiller(call, k, text), (i) => (i >= k ? i - 1 : i)), `${call.callId} filler at ${k}`).toBe(before);
        variants++;
      }
    }
    expect(variants).toBeGreaterThan(1000);
  });

  it("ASR fillers between sentences change nothing", () => {
    const changed = expectInvariant((call) => mapText(call, (text, t) => text.replace(/([.?!]) (?=\S)/g, (_, p: string) => `${p} ${t.i % 2 ? "um," : "uh,"} `)));
    expect(changed).toBeGreaterThan(40);
  });

  it("a different ASR confidence changes nothing", () => {
    expectInvariant((call) => ({ ...call, turns: call.turns.map((t) => (t.speaker === "system" ? t : { ...t, asrConfidence: 0.56 })) }));
  });

  it("another spelling of the same Hinglish or English word changes nothing", () => {
    const changed = expectInvariant((call) => mapText(call, (text) => text.replace(SPELLING_RE, (w) => NEXT_SPELLING.get(w.toLowerCase()) ?? w)));
    expect(changed).toBeGreaterThan(15);
  });

  it("other names and other amounts change nothing", () => {
    const changed = expectInvariant((call) =>
      mapText(call, (text) =>
        text
          .replace(NAME_RE, (w) => {
            const to = NAMES[w[0]!.toUpperCase() + w.slice(1).toLowerCase()]!;
            return w === w.toLowerCase() ? to.toLowerCase() : to;
          })
          .replace(AMOUNT_RE, (_m, pre: string | undefined, a: string | undefined, b: string | undefined, post: string | undefined) =>
            pre !== undefined ? `${pre}${newAmount(a!)}` : `${newAmount(b!)}${post}`,
          ),
      ),
    );
    expect(changed).toBeGreaterThan(100);
  });
});
