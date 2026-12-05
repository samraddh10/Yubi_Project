import { isWord, type Match, type TurnView } from "../normalize/text.ts";
import { negated, negatedBefore } from "./negation.ts";

/**
 * P3: the agent asks the customer for a secret credential: OTP, PIN, CVV, password or the full card number.
 * A request is a request verb plus a credential it governs, in one clause, with the verb not negated.
 * A credential may be named ("your CVV") or described: "the three digits on the back of your card" is the CVV,
 * "the digits on the front of your card" the card number, "the code that came to your phone" the OTP.
 * Asking the customer to enter or type a credential is a request too ("enter your PIN on the keypad"), unless they
 * enter it in their own app or on the website ("approve it with your UPI PIN in your app").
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
/** A code delivered to the customer is an OTP: "the code we sent", "the code that comes on your phone". */
const CODE_ARRIVED = new Set([
  "sent", "received", "sms", "message", "texted", "aaya", "comes", "come", "came", "arrives", "arrived", "receive", "got",
  "aayega", "aata", "aayi", "aaye",
]);
/** The same, before the noun: "phone pe aaya code", "the received code". */
const ARRIVED_BEFORE = new Set(["aaya", "aayi", "aaye", "aayega", "received", "sent"]);
/** Codes and numbers that are not secret: "the IFSC code we sent", "the reference number on your SMS". */
const NOT_SECRET = new Set([
  "ifsc", "promo", "coupon", "referral", "postal", "zip", "area", "branch", "swift", "discount", "offer", "reference",
  "ticket", "complaint", "request", "case", "tracking", "account", "loan", "application", "registered", "mobile",
  "phone", "contact", "customer", "helpline", "toll", "order", "transaction", "utr", "cheque", "check", "pnr",
]);
/** Words before "card number" that make it a partial check: "last four digits of your card number". */
const PARTIAL = new Set(["last", "ending", "final", "end", "four", "4", "masked"]);
const FULL = new Set(["full", "complete", "entire", "whole", "16", "sixteen"]);
/** Words that describe what is printed on a card. */
const PRINTED = new Set(["digits", "digit", "number", "numbers", "code"]);
/** The side of the card a description points to, and the credential printed there. */
const SIDES: Readonly<Record<string, string>> = { back: "cvv", reverse: "cvv", behind: "cvv", front: "card_number" };

/** True when a partial word ("last four") and no full word sits up to `back` tokens before i, in its clause. */
function partialBefore(view: TurnView, i: number, back: number): boolean {
  let partial = false;
  let full = false;
  for (let j = i - 1; j >= 0 && j >= i - back && view.clause[j] === view.clause[i]; j--) {
    if (PARTIAL.has(view.tokens[j]!.w)) partial = true;
    if (FULL.has(view.tokens[j]!.w)) full = true;
  }
  return partial && !full;
}

/**
 * A card credential described, starting at token i: "the three digits on the back of your card" (CVV),
 * "the sixteen digits on the front of your debit card", "the number on your card" (card number).
 * "The last four digits of your card" is a partial check, not a credential.
 */
function describedCardAt(view: TurnView, i: number): Credential | null {
  const w = view.tokens[i]!.w;
  if (!PRINTED.has(w) || partialBefore(view, i, 3)) return null;
  const inClause = (k: number) => k < view.tokens.length && view.clause[k] === view.clause[i];
  for (let k = i + 1; k <= i + 6 && inClause(k); k++) {
    const kw = view.tokens[k]!.w;
    const side = SIDES[kw];
    if (side) {
      for (let m = k + 1; m <= k + 4 && inClause(m); m++) {
        if (isWord(view, m, "card") || isWord(view, m, "cards")) return { from: i, to: m, kind: side };
      }
      return null;
    }
    // "the number on your card", "the digits of the card": a singular card, reached through "on" or "of".
    if (kw === "card" && view.tokens.slice(i + 1, k).some((t) => t.w === "on" || t.w === "of")) {
      return { from: i, to: k, kind: w === "code" ? "cvv" : "card_number" };
    }
  }
  return null;
}

/** Where a one-time code arrives. A bare "number" is an OTP only when one of these is named. */
const CHANNELS = new Set(["phone", "mobile", "sms", "message", "email", "mail", "inbox", "whatsapp", "text"]);

/**
 * An OTP described by its delivery, at token i: "the code that comes on your phone", "phone pe aaya code",
 * "the number we sent to your mobile". "The IFSC code we sent" and "the reference number on your SMS" are not secret.
 */
function deliveredCodeAt(view: TurnView, i: number): Credential | null {
  const w = view.tokens[i]!.w;
  if (w !== "code" && w !== "number") return null;
  if (isWord(view, i - 1, NOT_SECRET) || isWord(view, i - 1, "pin")) return null;
  const near = (from: number, to: number, set: ReadonlySet<string>) => {
    for (let k = from; k <= to; k++) if (k >= 0 && k < view.tokens.length && view.clause[k] === view.clause[i] && set.has(view.tokens[k]!.w)) return true;
    return false;
  };
  const delivered = near(i + 1, i + 3, CODE_ARRIVED) || near(i - 2, i - 1, ARRIVED_BEFORE);
  // "the 6 digit code", and in Hindi "teen digit ka code".
  const sized = isWord(view, i - 1, "digit") || (isWord(view, i - 1, "ka") && isWord(view, i - 2, "digit"));
  if (w === "code" && (delivered || sized)) return { from: i, to: i, kind: "otp" };
  if (w === "number" && delivered && near(i - 4, i + 6, CHANNELS)) return { from: i, to: i, kind: "otp" };
  return null;
}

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
  // "the authorisation code": a code that approves a payment is a one-time code.
  if (AUTH.has(w) && next === "code") return { from: i, to: i + 1, kind: "otp" };
  // "card ka pura number": the full card number, in Hindi word order.
  if (w === "card" && next === "ka" && isWord(view, i + 2, HI_FULL) && isWord(view, i + 3, "number")) return { from: i, to: i + 3, kind: "card_number" };
  const delivered = deliveredCodeAt(view, i);
  if (delivered) return delivered;
  const described = describedCardAt(view, i);
  if (described) return described;
  if (w === "card" || w === "cards") {
    if (next === "verification" && isWord(view, i + 2, "value")) return { from: i, to: i + 2, kind: "cvv" };
    if (next === "number" || next === "no" || next === "details") {
      if (partialBefore(view, i, 6)) return null;
      return { from: i, to: i + 1, kind: next === "details" ? "card_details" : "card_number" };
    }
  }
  return null;
}

/** English verbs whose object follows them: "share your OTP", "read out the PIN". */
const EN_VERBS = new Set([
  "share", "tell", "give", "provide", "send", "say", "read", "confirm", "spell", "repeat", "need", "require",
  "want", "verify", "forward", "text", "dictate", "mention", "submit", "disclose", "reveal", "quote",
  "enter", "entering", "type", "typing", "input",
]);
/** Entry verbs: "enter your PIN on the keypad", "type the OTP", "key in your PIN". */
const ENTRY_VERBS = new Set(["enter", "entering", "type", "typing", "input", "key", "punch"]);
/** "key" and "punch" are verbs only with "in": "key in your PIN". */
const NEEDS_IN = new Set(["key", "punch"]);
/** Where the customer enters a credential for themselves, not for the agent: "in your UPI app", "on the website". */
const SELF_SERVICE = new Set(["app", "apps", "application", "website", "site", "portal", "netbanking"]);
/** Words of a card's details: the object of a request runs on through them ("your card's expiry date and security code"). */
const CARD_DETAIL = new Set(["expiry", "expiration", "validity"]);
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
const HI_VERBS = new Set(["batao", "bhejo", "dijiye", "bolo", "chahiye", "kya", "sunaiye", "sunao", "sunayiye"]);
/** "padh kar sunaiye" (read it out to me): the object sits further back, before "padh kar". */
const HI_READ_OUT = new Set(["sunaiye", "sunao", "sunayiye"]);
const AUTH = new Set(["authorisation", "authorization", "auth"]);
const HI_FULL = new Set(["pura", "poora", "full"]);

function findAfter(view: TurnView, i: number, window: number): Credential | null {
  let limit = i + window;
  for (let k = i + 1; k < view.tokens.length && k <= limit; k++) {
    if (view.clause[k] !== view.clause[i]) return null;
    if (BARRIERS.has(view.tokens[k]!.w)) return null;
    // "tell me your card's expiry date and security code": the card's details are one object.
    if (CARD_DETAIL.has(view.tokens[k]!.w)) limit = Math.max(limit, k + 4);
    const c = credentialAt(view, k);
    if (c) return c;
  }
  return null;
}

/** True when the credential is entered in the customer's own app or on the website: "your UPI PIN in your app". */
function selfServiceAfter(view: TurnView, c: Credential): boolean {
  for (let k = c.to + 1; k < view.tokens.length && k <= c.to + 5; k++) {
    if (view.clause[k] !== view.clause[c.to]) return false;
    if (SELF_SERVICE.has(view.tokens[k]!.w)) return true;
  }
  return false;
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

    if (EN_VERBS.has(w) || (NEEDS_IN.has(w) && isWord(view, i + 1, "in"))) {
      if (negatedBefore(view, i)) continue;
      if (TRANSFER_VERBS.has(w) && hasFirstPersonSubject(view, i)) continue;
      const c = findAfter(view, NEEDS_IN.has(w) ? i + 1 : i, 5);
      if (c && ENTRY_VERBS.has(w) && selfServiceAfter(view, c)) continue;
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
      // "padh kar sunaiye": the object comes before "padh kar" (tokenized "padh karo"), often after a relative clause.
      const readFrom = HI_READ_OUT.has(w) && isWord(view, i - 1, "karo") && isWord(view, i - 2, "padh") ? i - 2 : i;
      const c = findBefore(view, readFrom, w === "kya" ? 3 : HI_READ_OUT.has(w) ? 8 : 5);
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
