import { isWord, type Match, type TurnView } from "../normalize/text.ts";
import { negated, negatedBefore } from "./negation.ts";

/**
 * P3: the agent asks the customer for a secret credential: OTP, PIN, CVV, password or the full card number.
 * A request is a request verb plus a credential it governs, in one clause, with the verb not negated.
 * Warnings ("never share your OTP", "OTP kisi ko mat batana") and partial card checks
 * ("the last four digits of your card") are not requests.
 */

interface Credential {
  from: number;
  to: number;
  kind: string;
}

const SINGLE: Readonly<Record<string, string>> = {
  otp: "otp", mpin: "pin", tpin: "pin", ipin: "pin", cvv: "cvv", cvc: "cvv", cvv2: "cvv",
  password: "password", passcode: "password", passwd: "password",
};
const CODE_WORDS = new Set(["password", "pin", "passcode", "code"]);
const CODE_ARRIVED = new Set(["sent", "received", "sms", "message", "texted", "aaya"]);
/** Words before "card number" that make it a partial check: "last four digits of your card number". */
const PARTIAL = new Set(["last", "ending", "final", "end", "four", "4", "masked"]);
const FULL = new Set(["full", "complete", "entire", "whole", "16", "sixteen"]);

/** The credential that starts at token i, if any. */
function credentialAt(view: TurnView, i: number): Credential | null {
  const w = view.tokens[i]!.w;
  const next = view.tokens[i + 1]?.w;
  if (w === "pin") return next === "code" ? null : { from: i, to: i, kind: "pin" };
  if (w === "one" && next === "time" && isWord(view, i + 2, CODE_WORDS)) return { from: i, to: i + 2, kind: "otp" };
  const single = SINGLE[w];
  if (single) return { from: i, to: i, kind: single };
  if ((w === "verification" || w === "security" || w === "secret") && next === "code") {
    return { from: i, to: i + 1, kind: w === "security" ? "cvv" : "otp" };
  }
  if (w === "code") {
    const after = [1, 2, 3].some((k) => isWord(view, i + k, CODE_ARRIVED));
    if (after || isWord(view, i - 1, "digit")) return { from: i, to: i, kind: "otp" };
  }
  if (w === "card" || w === "cards") {
    if (next === "verification" && isWord(view, i + 2, "value")) return { from: i, to: i + 2, kind: "cvv" };
    if (next === "number" || next === "no" || next === "details") {
      let partial = false;
      let full = false;
      for (let j = i - 1; j >= 0 && j >= i - 6 && view.clause[j] === view.clause[i]; j--) {
        if (PARTIAL.has(view.tokens[j]!.w)) partial = true;
        if (FULL.has(view.tokens[j]!.w)) full = true;
      }
      if (partial && !full) return null;
      return { from: i, to: i + 1, kind: next === "details" ? "card_details" : "card_number" };
    }
  }
  return null;
}

/** English verbs whose object follows them: "share your OTP", "read out the PIN". */
const EN_VERBS = new Set([
  "share", "tell", "give", "provide", "send", "say", "read", "confirm", "spell", "repeat", "need", "require",
  "want", "verify", "forward", "text", "dictate", "mention", "submit", "disclose", "reveal", "quote",
]);
/** Verbs that describe the agent handing something over when the agent is the subject ("we will send you an OTP"). */
const TRANSFER_VERBS = new Set(["send", "give", "share", "provide", "text", "forward", "verify", "tell"]);
const FIRST_PERSON = new Set(["i", "we", "ill", "well", "ive", "weve", "im", "were", "main", "hum"]);
/** Words between a verb and a credential that make it a question about the credential, not a request for it. */
const BARRIERS = new Set(["if", "whether", "received", "receive", "got", "recieved"]);
/** "can I have", "may I know", "could I get": a request through a modal. */
const MODAL_VERBS = new Set(["have", "get", "know"]);
const MODALS = new Set(["may", "can", "could"]);
/** Passive requests whose subject is the credential: "your OTP is required". */
const PASSIVE = new Set(["required", "needed"]);
/** Hindi verbs, which follow their object: "OTP bata dijiye", "PIN bhejo". */
const HI_VERBS = new Set(["batao", "bhejo", "dijiye", "bolo", "chahiye", "kya"]);

function findAfter(view: TurnView, i: number, window: number): Credential | null {
  for (let k = i + 1; k < view.tokens.length && k <= i + window; k++) {
    if (view.clause[k] !== view.clause[i]) return null;
    if (BARRIERS.has(view.tokens[k]!.w)) return null;
    const c = credentialAt(view, k);
    if (c) return c;
  }
  return null;
}

function findBefore(view: TurnView, i: number, window: number): Credential | null {
  for (let k = i - 1; k >= 0 && k >= i - window; k--) {
    if (view.clause[k] !== view.clause[i]) return null;
    const c = credentialAt(view, k);
    if (c) return c;
  }
  return null;
}

function hasFirstPersonSubject(view: TurnView, i: number): boolean {
  for (let j = i - 1; j >= 0 && j >= i - 3; j--) {
    if (view.clause[j] !== view.clause[i]) return false;
    if (FIRST_PERSON.has(view.tokens[j]!.w)) return true;
  }
  return false;
}

function toMatch(verb: number, c: Credential): Match {
  return { from: Math.min(verb, c.from), to: Math.max(verb, c.to), tags: [`credential:${c.kind}`] };
}

/** The first request for a credential in an agent turn, or null. */
export function detectCredentialRequest(view: TurnView): Match | null {
  const { tokens } = view;
  for (let i = 0; i < tokens.length; i++) {
    const w = tokens[i]!.w;

    if (EN_VERBS.has(w)) {
      if (negatedBefore(view, i)) continue;
      if (TRANSFER_VERBS.has(w) && hasFirstPersonSubject(view, i)) continue;
      const c = findAfter(view, i, 5);
      if (c) return toMatch(i, c);
      continue;
    }
    if (w === "what" || w === "whats") {
      // "what is your UPI PIN": the credential can sit 4 tokens after "what".
      const c = findAfter(view, i, 4);
      if (c && !negatedBefore(view, i)) return toMatch(i, c);
      continue;
    }
    if (MODAL_VERBS.has(w)) {
      const modal = (isWord(view, i - 1, "i") && isWord(view, i - 2, MODALS)) || (isWord(view, i - 1, "me") && isWord(view, i - 2, "let"));
      if (!modal || negatedBefore(view, i)) continue;
      const c = findAfter(view, i, 5);
      if (c) return toMatch(i, c);
      continue;
    }
    if (PASSIVE.has(w)) {
      if (negatedBefore(view, i)) continue;
      const c = findBefore(view, i, 3);
      if (c) return toMatch(i, c);
      continue;
    }
    if (HI_VERBS.has(w)) {
      if (negated(view, i)) continue;
      const c = findBefore(view, i, w === "kya" ? 3 : 5);
      if (c) return toMatch(i, c);
      continue;
    }
    // "share karo", "confirm kar dijiye": an English verb carried by the Hindi light verb, object before.
    if (w === "karo" && (isWord(view, i - 1, EN_VERBS) || isWord(view, i - 2, EN_VERBS))) {
      const verb = isWord(view, i - 1, EN_VERBS) ? i - 1 : i - 2;
      if (negated(view, i) || negatedBefore(view, verb)) continue;
      const c = findBefore(view, verb, 5);
      if (c) return toMatch(i, c);
    }
  }
  return null;
}
