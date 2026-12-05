import { amounts, digitRuns, numberSpans } from "../normalize/numbers.ts";
import type { Match, TurnView } from "../normalize/text.ts";
import { PHONE_CONTEXT } from "./pii.ts";

/**
 * P2: the agent states the customer's account details: an amount owed, an EMI, a balance, or a loan/account number.
 * A detail is a value (an amount, or an identifier of 6+ digits) next to a word about the account's state.
 * Saying *that* there is an account ("calling about your loan") is not a detail; generic offers
 * ("loans starting at ₹999 EMI") are not the customer's details either.
 */

const ACCOUNT_STATE = new Set([
  "outstanding", "due", "dues", "overdue", "pending", "balance", "emi", "emis", "installment", "kist", "baaki",
  "arrears", "penalty", "bill", "statement", "payable", "owe", "owed", "overdraft", "principal", "limit", "repayment",
  "bounced", "bounce", "unpaid", "amount", "total", "bacha", "bachi", "bache",
]);
const ID_CONTEXT = new Set(["account", "loan", "card", "customer", "reference", "ref", "agreement", "contract", "crn", "ac"]);
const OFFER_WORDS = new Set(["starting", "upto", "up", "low", "offer", "offers", "plans", "from", "scheme", "eligible"]);
const POSSESSIVE = new Set(["your", "yours", "ur", "aapka"]);
const MONTHS = new Set([
  "january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december",
  "jan", "feb", "mar", "apr", "jun", "jul", "aug", "sep", "sept", "oct", "nov", "dec",
]);
const STATE_WINDOW = 6;

function anyWithin(view: TurnView, from: number, to: number, window: number, set: ReadonlySet<string>): number {
  for (let j = Math.max(0, from - window); j <= Math.min(view.tokens.length - 1, to + window); j++) {
    if (j >= from && j <= to) continue;
    if (set.has(view.tokens[j]!.w)) return j;
  }
  return -1;
}

function phoneWordBefore(view: TurnView, from: number): boolean {
  for (let j = from - 1; j >= 0 && j >= from - 4; j--) {
    if (PHONE_CONTEXT.has(view.tokens[j]!.w)) return true;
  }
  return false;
}

/** True when the value looks like a calendar year after a month name ("March 2026"), which is a date, not an amount. */
function isYear(view: TurnView, from: number, value: number): boolean {
  return value >= 1900 && value <= 2100 && Number.isInteger(value) && from > 0 && MONTHS.has(view.tokens[from - 1]!.w);
}

/** The first account detail stated in an agent turn, or null. */
export function detectAccountDisclosure(view: TurnView): Match | null {
  const found: Match[] = [];

  // Amounts: marked or sized ones ("₹4,500", "twelve thousand"), and plain numbers ≥ 100 ("EMI 4500").
  const values = [
    ...amounts(view.tokens),
    ...numberSpans(view.tokens).filter((s) => s.value >= 100 && !s.sized),
  ];
  for (const v of values) {
    if (isYear(view, v.from, v.value)) continue;
    // A helpline number near "dues" ("for your dues, call 1800…") is a phone number, not an amount.
    if (!("marked" in v && v.marked) && phoneWordBefore(view, v.from)) continue;
    const state = anyWithin(view, v.from, v.to, STATE_WINDOW, ACCOUNT_STATE);
    if (state < 0) continue;
    const offer = anyWithin(view, v.from, v.to, STATE_WINDOW, OFFER_WORDS) >= 0;
    const personal = anyWithin(view, v.from, v.to, STATE_WINDOW + 2, POSSESSIVE) >= 0;
    if (offer && !personal) continue;
    found.push({ from: Math.min(v.from, state), to: Math.max(v.to, state), tags: ["account:amount"] });
  }

  // Identifiers: a loan or account number of 6+ digits right after the word for it.
  for (const run of digitRuns(view.tokens)) {
    if (run.digits.length < 6) continue;
    for (let j = run.from - 1; j >= 0 && j >= run.from - 4; j--) {
      if (ID_CONTEXT.has(view.tokens[j]!.w)) {
        found.push({ from: j, to: run.to, tags: ["account:number"] });
        break;
      }
    }
  }
  view.tokens.forEach((t, i) => {
    if (/^[a-z]{1,5}\d{6,}$/.test(t.w)) found.push({ from: i, to: i, tags: ["account:number"] });
  });

  if (found.length === 0) return null;
  return found.reduce((a, b) => (b.from < a.from ? b : a));
}
