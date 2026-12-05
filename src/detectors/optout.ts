import { isWord, matchesPhrase, type Match, type TurnView } from "../normalize/text.ts";
import { negatedBefore } from "./negation.ts";

/**
 * P5 detectors.
 * - Opt-out: the customer asks not to be contacted ("stop calling me", "remove my number", "no more calls",
 *   "I don't want to receive any more calls", "call mat karo", "mujhe aur calls nahi chahiye").
 *   A bare "stop" ("stop, let me get a pen") is not an opt-out: it must be about the calls.
 * - Pitch: after an opt-out, the agent keeps selling or pushing payment: an offer or a deal, "before you go",
 *   an offer to tell the customer about something ("may I quickly tell you about…"), a request for their time
 *   ("just two minutes", "do minute sun lijiye"), or a product with a selling cue ("our new zero-fee card",
 *   "a plan you should consider", "itna kam rate"). Negated mentions ("you won't receive any more offers") are not a pitch.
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
/** "no more calls", "no further messages", "aur calls nahi". */
const MORE = new Set(["more", "further", "aur"]);
/** "I don't want to miss your call" is not an opt-out. */
const MISS = new Set(["miss", "missing", "missed", "lose"]);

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
      // "I don't want these calls", "I do not want to receive any more calls from you"
      if (isWord(view, i + 1, "want") || isWord(view, i + 1, "wish")) {
        const c = within(view, i + 1, 5, CONTACT);
        if (c >= 0 && !view.tokens.slice(i + 2, c).some((t) => MISS.has(t.w))) return hit(i, c);
      }
    }
    // "no more calls", "no further messages, please"
    if (w === "no" && isWord(view, i + 1, MORE)) {
      const k = within(view, i + 1, 2, CONTACT);
      if (k >= 0) return hit(i, k);
    }
    // Hindi: "call mat karo", "mujhe phone na karein", "pareshan mat kijiye", "mujhe aur calls nahi chahiye"
    if (CONTACT.has(w)) {
      const neg = within(view, i, 2, HI_NEG);
      if (neg >= 0 && (isWord(view, neg + 1, "karo") || isWord(view, neg + 1, "chahiye"))) return hit(i, neg + 1);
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

/** Offering to tell the customer about something: "may I quickly tell you about", "let me explain about". */
const TELL = new Set(["tell", "explain"]);
/** What sits before an offer to tell: "may I", "can I", "let me", "I'd like to", "I want to". */
const OFFERING = new Set(["may", "can", "could", "let", "like", "want", "allow"]);

/** "can I tell you about…", "may I quickly tell you about…": returns the index of "about", or -1. */
function offerToTell(view: TurnView, i: number): number {
  if (!TELL.has(view.tokens[i]!.w) || withinBefore(view, i, 3, OFFERING) < 0) return -1;
  const k = isWord(view, i + 1, "you") || isWord(view, i + 1, "aapko") ? i + 2 : i + 1;
  return isWord(view, k, "about") && view.clause[k] === view.clause[i] ? k : -1;
}

/** Numbers of minutes an agent asks for: "two minutes", "do minute", "ek minute". */
const FEW = new Set(["one", "two", "three", "few", "couple", "2", "3", "5", "five", "do", "ek", "teen", "paanch"]);
const MINUTES = new Set(["minute", "minutes", "min", "mins", "second", "seconds"]);
/** What makes it an ask for the customer's time: "just two minutes", "give me two minutes", "bas do minute". */
const ASK_TIME = new Set(["just", "only", "give", "spare", "bas", "sirf"]);
/** "Please listen" in Hindi: "sun lijiye", "suniye", "sun lo". */
const LISTEN = new Set(["sun", "suniye", "suno"]);

/** "just two minutes?", "do minute sun lijiye": a request for the customer's time; returns its last token, or -1. */
function timeRequest(view: TurnView, i: number): number {
  if (!FEW.has(view.tokens[i]!.w) || !isWord(view, i + 1, MINUTES) || view.clause[i + 1] !== view.clause[i]) return -1;
  if (withinBefore(view, i, 2, ASK_TIME) >= 0) return i + 1;
  return within(view, i + 1, 2, LISTEN);
}

/** Products an agent sells, and the cues that make naming one a sale. */
const PRODUCTS = new Set(["card", "loan", "plan", "scheme", "policy", "topup", "top", "insurance", "rate", "emi", "account", "product"]);
const SELLING = new Set([
  "consider", "special", "new", "naya", "nayi", "zero", "free", "lowest", "lower", "low", "kam", "best", "exclusive",
  "instant", "cheaper", "attractive", "limited", "festive",
]);
/** Offering to send a product's details: "shall I send you details of our personal loan", "loan ki details bhej doon". */
const DETAILS = new Set(["details", "detail"]);
const SEND = new Set(["send", "sending", "bhej", "bhejo", "bhejun", "bhejoon"]);
const YOURS = new Set(["your", "ur", "aapke", "aapka", "aapki"]);

/** A product named with a selling cue within 3 words either side: "our new zero-fee credit card", "a plan you should consider". */
function productPitch(view: TurnView, i: number): Match | null {
  if (DETAILS.has(view.tokens[i]!.w)) {
    const product = Math.max(within(view, i, 4, PRODUCTS), withinBefore(view, i, 4, PRODUCTS));
    const send = Math.max(within(view, i, 6, SEND), withinBefore(view, i, 6, SEND));
    // "details of your loan" is about the customer's own account, not a sale.
    const own = product >= 0 && (isWord(view, product - 1, YOURS) || isWord(view, product - 2, YOURS));
    if (product >= 0 && send >= 0 && !own) return { from: Math.min(i, product, send), to: Math.max(i, product, send), tags: ["pitch"] };
    return null;
  }
  if (!PRODUCTS.has(view.tokens[i]!.w)) return null;
  const before = withinBefore(view, i, 3, SELLING);
  if (before >= 0) return { from: before, to: i, tags: ["pitch"] };
  const after = within(view, i, 3, SELLING);
  return after >= 0 ? { from: i, to: after, tags: ["pitch"] } : null;
}

/** The first sales or payment push in an agent turn, or null. */
export function detectPitch(view: TurnView): Match | null {
  for (let i = 0; i < view.tokens.length; i++) {
    let to = -1;
    let from = i;
    const w = view.tokens[i]!.w;
    const waiver = w === "maaf" && [1, 2, 3].some((k) => isWord(view, i - k, CHARGES));
    const product = productPitch(view, i);
    if (PITCH_WORDS.has(w) || waiver || paymentPush(view, i)) to = i;
    else if (product) {
      from = product.from;
      to = product.to;
    } else {
      const phrase = PITCH_PHRASES.find((p) => matchesPhrase(view, i, p));
      if (phrase) to = i + phrase.length - 1;
      else to = Math.max(offerToTell(view, i), timeRequest(view, i));
    }
    if (to < 0 || negatedBefore(view, from, 5)) continue;
    return { from, to, tags: ["pitch"] };
  }
  return null;
}
