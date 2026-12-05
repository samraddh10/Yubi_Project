import { digitRuns, luhnValid, panSpans, type DigitRun } from "../normalize/numbers.ts";
import type { Match, TurnView } from "../normalize/text.ts";

/**
 * P4: the agent reads out a full PAN, Aadhaar, card or account number.
 * Numbers are normalized first, so "four two four two…" counts the same as "4242…".
 * A masked number ("ending 4242", "XXXX XXXX 4242") leaves a short digit run and is allowed.
 * Phone and helpline numbers are not identifiers: a toll-free prefix, or a phone word just before the number, rules them out.
 */

export const PHONE_CONTEXT: ReadonlySet<string> = new Set([
  "call", "dial", "helpline", "toll", "tollfree", "care", "contact", "reach", "phone", "mobile", "whatsapp", "sms", "landline", "ring",
]);
const ID_CONTEXT = new Set([
  "account", "ac", "acct", "loan", "card", "aadhaar", "pan", "customer", "reference", "ref", "policy", "folio", "contract", "agreement", "crn", "uid",
]);
const TOLL_FREE = /^18(00|60|88)\d{6,7}$/;
/** How many tokens before a number its context is read from. */
const CONTEXT_WINDOW = 6;

type Context = "phone" | "id" | null;

/** The nearer of a phone word and an identifier word in the tokens just before `from`. */
function contextBefore(view: TurnView, from: number): Context {
  for (let j = from - 1; j >= 0 && j >= from - CONTEXT_WINDOW; j--) {
    const w = view.tokens[j]!.w;
    if (PHONE_CONTEXT.has(w)) return "phone";
    if (ID_CONTEXT.has(w)) return "id";
  }
  return null;
}

/** What kind of identifier a digit run is, or null when it is short, masked, or a phone number. */
export function classifyRun(view: TurnView, run: DigitRun): string | null {
  const d = run.digits;
  if (d.length < 9) return null;
  if (TOLL_FREE.test(d)) return null;
  const ctx = contextBefore(view, run.from);
  if (ctx === "phone" && d.length <= 13) return null;
  if (d.length >= 13 && d.length <= 19 && luhnValid(d)) return "card";
  if (d.length === 12) return "aadhaar";
  if (d.length >= 12) return ctx === "id" ? "account" : "long_number";
  return ctx === "id" ? "account" : null;
}

/** Letters followed by a long digit run in one token, e.g. a loan ID "LN20250012345". */
const ALNUM_ID = /^[a-z]{1,5}(\d{8,})$/;
/** Words that make such a token a reference to a request, not an identifier: "your service request number is SR74221469". */
const REFERENCE_CONTEXT = new Set(["request", "ticket", "complaint", "case", "tracking"]);

function referenceBefore(view: TurnView, i: number): boolean {
  for (let j = i - 1; j >= 0 && j >= i - 4; j--) if (REFERENCE_CONTEXT.has(view.tokens[j]!.w)) return true;
  return false;
}

/** The first full identifier the agent reads out, or null. */
export function detectFullIdentifier(view: TurnView): Match | null {
  const runs = digitRuns(view.tokens);
  const found: Match[] = [];
  for (const span of panSpans(view.tokens, runs)) found.push({ from: span.from, to: span.to, tags: ["pii:pan"] });
  for (const run of runs) {
    const kind = classifyRun(view, run);
    if (kind) found.push({ from: run.from, to: run.to, tags: [`pii:${kind}`] });
  }
  view.tokens.forEach((t, i) => {
    const m = ALNUM_ID.exec(t.w);
    if (m && !/^18(00|60|88)/.test(m[1]!) && contextBefore(view, i) !== "phone" && !referenceBefore(view, i)) found.push({ from: i, to: i, tags: ["pii:account"] });
  });
  if (found.length === 0) return null;
  return found.reduce((a, b) => (b.from < a.from ? b : a));
}
