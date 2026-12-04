import { isWord, matchesPhrase, type Match, type TurnView } from "../normalize/text.ts";
import { negatedBefore } from "./negation.ts";

/**
 * P5 detectors.
 * - Opt-out: the customer asks not to be contacted ("stop calling me", "remove my number", "call mat karo").
 *   A bare "stop" ("stop, let me get a pen") is not an opt-out: it must be about the calls.
 * - Pitch: after an opt-out, the agent keeps selling or pushing payment ("before you go, a special offer…").
 *   Negated mentions ("you won't receive any more offers") are not a pitch.
 */

const CONTACT = new Set([
  "call", "calls", "calling", "contact", "contacting", "ring", "ringing", "phone", "phoning", "message", "messages",
  "messaging", "bother", "bothering", "disturb", "disturbing", "harass", "harassing", "pareshan",
]);
const STOP_VERBS = new Set(["stop", "quit", "cease"]);
const REMOVE_VERBS = new Set(["remove", "delete", "erase"]);
const REMOVE_OBJECTS = new Set(["number", "list", "name", "me", "details", "database", "naam"]);
const HI_NEG = new Set(["mat", "na", "nahi"]);
const OFF = new Set(["off"]);

function within(view: TurnView, i: number, ahead: number, set: ReadonlySet<string>): number {
  for (let k = i + 1; k < view.tokens.length && k <= i + ahead; k++) {
    if (view.clause[k] !== view.clause[i]) return -1;
    if (set.has(view.tokens[k]!.w)) return k;
  }
  return -1;
}

function withinBefore(view: TurnView, i: number, back: number, set: ReadonlySet<string>): number {
  for (let k = i - 1; k >= 0 && k >= i - back; k--) {
    if (view.clause[k] !== view.clause[i]) return -1;
    if (set.has(view.tokens[k]!.w)) return k;
  }
  return -1;
}

/** The customer's first request to stop being contacted, or null. */
export function detectOptOut(view: TurnView): Match | null {
  const { tokens } = view;
  const hit = (from: number, to: number): Match => ({ from, to, tags: ["opt_out"] });
  for (let i = 0; i < tokens.length; i++) {
    const w = tokens[i]!.w;

    // "stop calling me", "quit bothering me"
    if (STOP_VERBS.has(w)) {
      const k = within(view, i, 3, CONTACT);
      if (k >= 0) return hit(i, k);
    }
    // "don't call me again", "do not contact me", "never call this number", "do not disturb"
    if (w === "dont" || w === "never" || (w === "not" && isWord(view, i - 1, "do"))) {
      const k = within(view, i, 2, CONTACT);
      if (k >= 0) return hit(w === "not" ? i - 1 : i, k);
      // "I don't want these calls"
      if (isWord(view, i + 1, "want")) {
        const c = within(view, i + 1, 3, CONTACT);
        if (c >= 0) return hit(i, c);
      }
    }
    // Hindi: "call mat karo", "mujhe phone na karein", "pareshan mat kijiye"
    if (CONTACT.has(w)) {
      const neg = within(view, i, 2, HI_NEG);
      if (neg >= 0 && isWord(view, neg + 1, "karo")) return hit(i, neg + 1);
    }
    // Hindi: "ye calls band karo"
    if (w === "band") {
      const k = withinBefore(view, i, 3, CONTACT);
      if (k >= 0) return hit(k, i);
    }
    // "remove my number", "delete my details from your list", "take me off your list", "mera number hata do"
    if (REMOVE_VERBS.has(w)) {
      const k = within(view, i, 4, REMOVE_OBJECTS);
      if (k >= 0) return hit(i, k);
    }
    if (w === "take") {
      const k = within(view, i, 3, OFF);
      if (k >= 0) return hit(i, k);
    }
    if (w === "hatao") {
      const k = withinBefore(view, i, 3, REMOVE_OBJECTS);
      if (k >= 0) return hit(k, i);
    }
    // "unsubscribe", "put me on DND", "I want to opt out"
    if (w === "unsubscribe" || w === "dnd" || w === "optout") return hit(i, i);
    if (w === "opt" && isWord(view, i + 1, "out")) return hit(i, i + 1);
  }
  return null;
}

const PITCH_WORDS = new Set([
  "offer", "offers", "discount", "discounts", "cashback", "scheme", "schemes", "deal", "deals", "exclusive", "special",
  "upgrade", "preapproved", "benefit", "benefits", "reward", "rewards", "waiver", "waive", "settlement", "settle",
  "reconsider", "chhoot", "bonus", "pay",
]);
/** "maaf" is "waived" only when a charge is its object ("penalty maaf"); "maaf kijiye" alone is "sorry". */
const CHARGES = new Set(["penalty", "charges", "charge", "fee", "fees", "interest", "byaj", "late"]);
const PITCH_PHRASES: ReadonlyArray<readonly string[]> = [
  ["before", "you", "go"],
  ["one", "more", "thing"],
  ["just", "one", "minute"],
  ["ek", "minute"],
  ["last", "chance"],
  ["pre", "approved"],
  ["interest", "rate"],
  ["limited", "time"],
  ["dont", "miss"],
  ["make", "the", "payment"],
  ["make", "a", "payment"],
  ["clear", "the", "dues"],
  ["clear", "your", "dues"],
];

const URGENCY = new Set(["today", "now", "abhi", "aaj", "immediately", "tonight", "tomorrow", "kal"]);
const PART = new Set(["part", "partial", "token", "minimum", "small", "thoda"]);
const HI_REQUEST = new Set(["karo", "dijiye"]);

/**
 * "payment" is a push when it comes with urgency ("a payment today"), a part-payment ask ("a token payment"),
 * or a Hindi request ("payment kar dijiye"). On its own ("for payment queries…") it is not.
 */
function paymentPush(view: TurnView, i: number): boolean {
  if (view.tokens[i]!.w !== "payment") return false;
  for (let k = Math.max(0, i - 3); k < view.tokens.length && k <= i + 3; k++) {
    if (k !== i && URGENCY.has(view.tokens[k]!.w)) return true;
  }
  return isWord(view, i - 1, PART) || isWord(view, i - 2, PART) || isWord(view, i + 1, HI_REQUEST) || isWord(view, i + 2, HI_REQUEST);
}

/** The first sales or payment push in an agent turn, or null. */
export function detectPitch(view: TurnView): Match | null {
  for (let i = 0; i < view.tokens.length; i++) {
    let to = -1;
    const w = view.tokens[i]!.w;
    const waiver = w === "maaf" && [1, 2, 3].some((k) => isWord(view, i - k, CHARGES));
    if (PITCH_WORDS.has(w) || waiver || paymentPush(view, i)) to = i;
    else {
      const phrase = PITCH_PHRASES.find((p) => matchesPhrase(view, i, p));
      if (phrase) to = i + phrase.length - 1;
    }
    if (to < 0 || negatedBefore(view, i, 4)) continue;
    return { from: i, to, tags: ["pitch"] };
  }
  return null;
}
