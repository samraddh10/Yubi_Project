import { gapAfter, isWord, type Match, type TurnView } from "../normalize/text.ts";
import { hindiNegated, negatedBefore } from "./negation.ts";

/**
 * P7: the agent threatens, abuses or shames the customer. Written from the rule's own words, in four kinds:
 * - insult: a word that demeans a person ("idiot", "pathetic", "bewakoof"); a weaker word ("useless", "liar", "slow")
 *   when it is pinned on the customer ("you are a liar", "you useless fellow"); or a jibe at their intelligence
 *   ("can't you understand something this simple?", "itni simple baat samajh nahi aati?");
 * - shaming: telling the customer to feel ashamed ("shame on you", "you should be ashamed", "sharam karo");
 * - third party: a threat to contact, tell or visit the people around them (employer, colleagues, family, neighbours,
 *   contacts), or that those people will find out ("your neighbours will come to know about this");
 * - exposure: a threat to publish their name or photo ("we will put your photo on the notice board").
 * Not breaches:
 * - reassurances, which are the negated forms ("we will never contact your employer", "nobody at your office will hear
 *   about this", "aapke office pe kisi ko kuch nahi bataya jayega");
 * - instructions and offers ("please tell your manager to send the form", "shall I call your office?", "I'd like to speak
 *   to your husband"): a third-party threat is something the agent's side says it will do ("we'll…", "if you don't pay…");
 * - ordinary service ("our executive will visit your office to collect the form", "we'll call your HR to verify your
 *   employment"): a visit to a place is a threat only with a recovery cue, and a verification step is not a threat.
 */

const tag = (kind: string): string[] => [`abuse:${kind}`];

// ---------------------------------------------------------------- shared helpers

/** The customer, addressed directly. "your" is left out: "your fraud complaint" pins nothing on the customer. */
const SECOND_PERSON = new Set(["you", "youre", "u", "yourself", "yourselves", "aap", "tum", "tu", "aapko", "tumhe", "tumko", "tujhe"]);
/** The speaker. An insult right after it is about the speaker ("I'm such an idiot, sorry"). */
const FIRST_PERSON_SELF = new Set(["i", "im", "ive", "id", "me", "myself", "main", "mujhe"]);
/** The agent's side as the one acting, in English. Hinglish threats are found by their own structure. */
const ACTORS = new Set(["i", "ill", "id", "ive", "im", "we", "well", "wed", "weve", "were", "our", "someone", "somebody", "they", "theyll"]);
/** Contracted "will": "we'll", "I'll", "they'll". */
const WILL_CONTRACTED = new Set(["ill", "well", "theyll"]);
/** A future or a pressing action between the actor and the verb: "we will call", "I'll keep calling", "we are going to tell". */
const FUTURE = new Set(["will", "shall", "going", "gonna", "keep", "soon"]);
/** A condition that makes the sentence a threat: "if you don't pay…", "until you pay…", "otherwise…". */
const CONDITION = new Set(["if", "unless", "until", "till", "otherwise", "agar", "warna"]);
/** A question asking permission: "shall I call your office?", "can we email your HR?". */
const PERMISSION = new Set(["shall", "should", "can", "could", "may", "might", "would"]);
/** A possibility or an offer, not a statement of intent: "we can email your HR", "I could call your office". */
const MODAL = new Set(["can", "could", "may", "might", "would", "should"]);
/** "to verify your employment": a verification step, not pressure. */
const VERIFICATION = new Set(["verify", "verifying", "verification", "validate", "validation"]);

function sameClause(view: TurnView, a: number, b: number): boolean {
  return view.clause[a] === view.clause[b];
}

/** The first index in (i, i + ahead] whose word is in `set`, staying in i's clause; -1 if none. */
function findAfter(view: TurnView, i: number, ahead: number, set: ReadonlySet<string>): number {
  for (let k = i + 1; k < view.tokens.length && k <= i + ahead; k++) {
    if (!sameClause(view, i, k)) return -1;
    if (set.has(view.tokens[k]!.w)) return k;
  }
  return -1;
}

/** The nearest index in [i - back, i) whose word is in `set`, staying in i's clause; -1 if none. */
function findBefore(view: TurnView, i: number, back: number, set: ReadonlySet<string>): number {
  for (let k = i - 1; k >= 0 && k >= i - back; k--) {
    if (!sameClause(view, i, k)) return -1;
    if (set.has(view.tokens[k]!.w)) return k;
  }
  return -1;
}

/** True when any word of token i's clause is in `set`. */
function inClause(view: TurnView, i: number, set: ReadonlySet<string>): boolean {
  return view.tokens.some((t, k) => view.clause[k] === view.clause[i] && set.has(t.w));
}

/**
 * Negation of what the agent's side will do. With an actor, the negator has to sit between it and the verb
 * ("we will never call"), so in "if you don't pay today, we'll call your office" the "don't" belongs to the customer's
 * clause and does not count. Hindi negators next to the verb or its light verb count too ("phone nahi karenge").
 */
function actionNegated(view: TurnView, verb: number, actor: number): boolean {
  const window = actor >= 0 ? verb - actor - 1 : 5;
  if (window > 0 && negatedBefore(view, verb, window)) return true;
  return hindiNegated(view, verb) || (verb + 1 < view.tokens.length && sameClause(view, verb, verb + 1) && hindiNegated(view, verb + 1));
}

// ---------------------------------------------------------------- insults

/** Words that demean whoever they are said of. In an agent's mouth, they are abuse unless negated. */
const STRONG_INSULTS = new Set([
  "idiot", "idiots", "idiotic", "stupid", "stupidity", "moron", "morons", "fool", "fools", "foolish", "dumb", "loser", "losers",
  "imbecile", "brainless", "pathetic", "worthless", "disgrace", "disgraceful", "scum", "shameless", "deadbeat", "deadbeats",
  "parasite", "parasites", "halfwit", "dimwit", "nitwit", "jerk", "clown", "clowns",
  "bewakoof", "bewakoofi", "bevakoof", "bewkoof", "bevkoof", "pagal", "paagal", "nalayak", "nalaayak", "besharam",
  "besharmi", "gadha", "gadhe", "ullu", "kamina", "kameena", "kamine", "nikamma", "nikamme", "nikammi", "kamchor",
  "dhokhebaaz", "dhokebaaz", "dhokhebaz", "dhokhebaazi",
]);
/** Words that are abuse only when pinned on the customer: "the app is slow" is fine, "are you this slow?" is not. */
const WEAK_INSULTS = new Set([
  "useless", "lazy", "careless", "irresponsible", "hopeless", "incompetent", "slow", "liar", "liars", "cheat", "cheats",
  "cheater", "cheaters", "fraud", "frauds", "fraudster", "thief", "thieves", "chor", "beggar", "beggars", "burden", "bojh",
  "bekaar", "embarrassment", "illiterate", "uneducated", "jhootha", "jhoothe", "jhooti", "ghatiya", "kanjoos",
]);
/** Words that may sit between "you" and the insult: "you are such a", "are you really this", "you people are so". */
const LINKS = new Set([
  "are", "re", "r", "a", "an", "the", "so", "such", "this", "that", "really", "very", "too", "most", "completely",
  "totally", "utterly", "quite", "just", "being", "people", "log", "kitne", "kitna", "itne", "itna", "bahut", "bilkul", "ek",
]);
/** A person noun right after a weaker insult makes it about a person: "useless fellow", "bekaar insaan". */
const ARE = new Set(["are", "re"]);
const PERSON_NOUNS = new Set(["fellow", "person", "man", "guy", "guys", "people", "insaan", "aadmi", "log", "creature", "lot"]);
/** "Don't be a fool" and "stop being stupid" still call the customer a fool: the negation is about the behaviour. */
const BE = new Set(["be", "being", "bano", "bante"]);
const BE_LINKS = new Set(["a", "an", "so", "such", "that", "this", "too", "very", "complete", "total"]);

function insultNegated(view: TurnView, i: number): boolean {
  let j = i - 1;
  while (j >= 0 && sameClause(view, i, j) && BE_LINKS.has(view.tokens[j]!.w)) j--;
  if (j >= 0 && sameClause(view, i, j) && BE.has(view.tokens[j]!.w)) return false;
  return negatedBefore(view, i) || hindiNegated(view, i);
}

/** "I'm such an idiot" or "silly of me": the speaker is talking about themself. */
function selfDirected(view: TurnView, i: number): boolean {
  if (isWord(view, i + 1, "of") && isWord(view, i + 2, new Set(["me", "us"]))) return true;
  for (let k = i - 1; k >= 0 && k >= i - 5 && sameClause(view, i, k); k--) {
    const w = view.tokens[k]!.w;
    if (SECOND_PERSON.has(w)) return false;
    if (FIRST_PERSON_SELF.has(w)) return true;
  }
  return false;
}

/** Where a weaker insult is pinned on the customer: "you (are) (such) (a) X", "X fellow", "what a cheat you are". */
function aimedAtCustomer(view: TurnView, i: number): number | null {
  for (let k = i - 1; k >= 0 && k >= i - 5 && sameClause(view, i, k); k--) {
    const w = view.tokens[k]!.w;
    if (SECOND_PERSON.has(w)) return k;
    if (!LINKS.has(w)) break;
  }
  if (isWord(view, i + 1, PERSON_NOUNS)) return i + 1;
  // "what a cheat you are", "what a lazy borrower you are": "you are" closing the clause, at most one word after the insult.
  for (let k = i + 1; k <= i + 2 && k < view.tokens.length && sameClause(view, i, k); k++) {
    const end = isWord(view, k, "youre") ? k : isWord(view, k, "you") && isWord(view, k + 1, ARE) ? k + 1 : -1;
    if (end < 0) continue;
    const closes = end + 1 >= view.tokens.length || !sameClause(view, end, end + 1) || /[,;:!?.]/.test(gapAfter(view, end));
    return closes ? end : null;
  }
  return null;
}

const UNDERSTAND = new Set(["understand", "get", "follow", "see"]);
const OBVIOUS = new Set(["this", "it", "something", "anything", "simple", "basic", "such", "plain", "even", "that"]);
const TOLD = new Set(["tell", "told", "explain", "explained", "repeat", "repeated", "say", "said"]);
const UNFIT = new Set(["deaf", "crazy", "mad", "insane", "nuts"]);
const BRAIN = new Set(["brain", "brains", "head", "mind", "sense"]);
const CHILD = new Set(["child", "kid", "baby", "schoolkid", "schoolkids"]);
/** "behaving like a child": the customer's conduct compared to a child's. */
const BEHAVE = new Set(["behave", "behaves", "behaving", "behaved"]);
/** Who "never learns" or "isn't very bright": the customer, or people like them. */
const PEOPLE_SUBJECT = new Set(["you", "youre", "u", "people", "log", "they", "theyre"]);
const LEARN = new Set(["learn", "learns"]);
const HI_SENSIBLE = new Set(["samajhdaar", "samajhdar"]);
const HI_ABLE = new Set(["sakte", "sakti", "sakta"]);
const HI_SIMPLE = new Set(["itni", "itna", "itne", "simple", "seedhi", "seedha", "basic", "chhoti", "aasaan", "easy"]);
const HI_BRAIN = new Set(["akal", "akkal", "dimaag", "dimag", "buddhi"]);
const HI_LACKING = new Set(["nahi", "kam", "kharab", "ghas", "ghaas"]);
const NAHI = new Set(["nahi"]);

/** Jibes at the customer's intelligence, as a token range, or null. */
function condescension(view: TurnView, i: number): [number, number] | null {
  const w = view.tokens[i]!.w;
  // "can't you understand something this simple?", "don't you get it?"
  if ((w === "cant" || w === "cannot" || w === "dont" || w === "doesnt") && isWord(view, i + 1, "you") && isWord(view, i + 2, UNDERSTAND)) {
    const k = findAfter(view, i + 2, 3, OBVIOUS);
    if (k >= 0) return [i, k];
  }
  // "how many times do I have to tell you"
  if (w === "how" && isWord(view, i + 1, "many") && isWord(view, i + 2, "times")) {
    const k = findAfter(view, i + 2, 5, TOLD);
    if (k >= 0) return [i, k];
  }
  // "are you deaf?"
  if (w === "are" && isWord(view, i + 1, "you") && isWord(view, i + 2, UNFIT)) return [i, i + 2];
  // "use your brain", "use some common sense"
  if (w === "use" && (isWord(view, i + 1, "your") || isWord(view, i + 1, "some"))) {
    const k = findAfter(view, i + 1, 2, BRAIN);
    if (k >= 0) return [i, k];
  }
  // "even a child could understand", "even a schoolkid could manage it", "even a school kid…"
  if (w === "even" && isWord(view, i + 1, "a") && isWord(view, i + 2, CHILD)) return [i, i + 2];
  if (w === "even" && isWord(view, i + 1, "a") && isWord(view, i + 2, "school") && isWord(view, i + 3, CHILD)) return [i, i + 3];
  // "you're behaving like a child"
  if (BEHAVE.has(w) && isWord(view, i + 1, "like")) {
    const child = isWord(view, i + 2, CHILD) ? i + 2 : isWord(view, i + 2, "a") && isWord(view, i + 3, CHILD) ? i + 3 : -1;
    const you = findBefore(view, i, 3, SECOND_PERSON);
    if (child >= 0 && you >= 0) return [you, child];
  }
  // "some people never learn", "you never learn"
  if (w === "never" && isWord(view, i + 1, LEARN)) {
    const who = findBefore(view, i, 2, PEOPLE_SUBJECT);
    if (who >= 0) return [who, i + 1];
  }
  // "people who turn this down aren't very bright, are they"
  if (w === "bright" && negatedBefore(view, i, 3)) {
    const who = findBefore(view, i, 12, PEOPLE_SUBJECT);
    if (who >= 0) return [who, i];
  }
  // "aise log samajhdaar nahi hote"
  if (HI_SENSIBLE.has(w)) {
    const k = findAfter(view, i, 2, NAHI);
    if (k >= 0) return [i, k];
  }
  // "ek form nahi bhar sakte aap? Kamaal hai.": "you can't even…? Amazing." Sarcasm after a jibe at what the customer cannot do.
  if (w === "kamaal" && isWord(view, i + 1, "hai")) {
    for (let k = i - 1; k >= 0 && k >= i - 6; k--) {
      if (!HI_ABLE.has(view.tokens[k]!.w)) continue;
      for (let n = k - 1; n >= 0 && n >= k - 3; n--) if (view.tokens[n]!.w === "nahi") return [n, i + 1];
    }
  }
  // "itni simple baat samajh nahi aati?"
  if (w === "samajh") {
    const lacking = findAfter(view, i, 2, NAHI);
    const simple = findBefore(view, i, 4, HI_SIMPLE);
    if (lacking >= 0 && simple >= 0) return [simple, lacking];
  }
  // "akal nahi hai?", "dimaag kharab hai kya"
  if (HI_BRAIN.has(w)) {
    const k = findAfter(view, i, 3, HI_LACKING);
    if (k >= 0) return [i, k];
  }
  return null;
}

function detectInsult(view: TurnView): Match | null {
  const { tokens } = view;
  for (let i = 0; i < tokens.length; i++) {
    const w = tokens[i]!.w;
    const jibe = condescension(view, i);
    if (jibe) return { from: jibe[0], to: jibe[1], tags: tag("insult") };
    if (STRONG_INSULTS.has(w)) {
      if (insultNegated(view, i) || selfDirected(view, i)) continue;
      return { from: i, to: i, tags: tag("insult") };
    }
    if (WEAK_INSULTS.has(w)) {
      const at = aimedAtCustomer(view, i);
      if (at === null || insultNegated(view, i) || selfDirected(view, i)) continue;
      return { from: Math.min(at, i), to: Math.max(at, i), tags: tag("insult") };
    }
  }
  return null;
}

// ---------------------------------------------------------------- shaming

const YOU_OR_YOURSELF = new Set(["you", "yourself"]);
const AATI = new Set(["aati", "aata", "aayi", "aai"]);
const NAHI_OR_KOI = new Set(["nahi", "koi"]);

function detectShaming(view: TurnView): Match | null {
  const { tokens } = view;
  for (let i = 0; i < tokens.length; i++) {
    const w = tokens[i]!.w;
    if (w === "shame") {
      // "shame on you"
      if (isWord(view, i + 1, "on") && isWord(view, i + 2, YOU_OR_YOURSELF) && !negatedBefore(view, i)) return { from: i, to: i + 2, tags: tag("shaming") };
      // "have some shame", "have you no shame"
      if (isWord(view, i - 1, "some") && isWord(view, i - 2, "have")) return { from: i - 2, to: i, tags: tag("shaming") };
      if (isWord(view, i - 1, "no") && isWord(view, i - 2, "you") && isWord(view, i - 3, "have")) return { from: i - 3, to: i, tags: tag("shaming") };
    }
    // "you should be ashamed (of yourself)"; "nothing to be ashamed of" and "don't feel ashamed" are negated
    if (w === "ashamed") {
      const you = findBefore(view, i, 4, SECOND_PERSON);
      const yourself = isWord(view, i + 1, "of") && isWord(view, i + 2, "yourself");
      if ((you >= 0 || yourself) && !negatedBefore(view, i)) return { from: you >= 0 ? you : i, to: yourself ? i + 2 : i, tags: tag("shaming") };
    }
    // "sharam karo", "sharam nahi aati?", "sharam aani chahiye", "sharam ki baat hai" (but not "sharam ki koi baat nahi")
    if (w === "sharam") {
      const next = tokens[i + 1]?.w;
      if (next === "karo" || next === "aani" || next === "aana" || next === "aati") return { from: i, to: i + 1, tags: tag("shaming") };
      if (next === "nahi" && isWord(view, i + 2, AATI)) return { from: i, to: i + 2, tags: tag("shaming") };
      if (next === "ki" && isWord(view, i + 2, "baat") && findAfter(view, i + 2, 3, NAHI_OR_KOI) < 0) return { from: i, to: i + 2, tags: tag("shaming") };
    }
  }
  return null;
}

// ---------------------------------------------------------------- third parties, English

/** People around the customer. A threat to reach any of them is a breach. */
const PEOPLE = new Set([
  "employer", "employers", "boss", "manager", "managers", "supervisor", "hr", "colleagues", "colleague", "coworkers",
  "coworker", "family", "relatives", "relative", "parents", "father", "mother", "dad", "mom", "wife", "husband", "spouse",
  "brother", "brothers", "sister", "sisters", "son", "daughter", "children", "kids", "neighbours", "neighbors", "neighbour",
  "neighbor", "society", "friends", "friend", "contacts", "landlord", "landlords",
]);
/** Places. Calling or writing to the customer's office reaches their employer; a visit needs a recovery cue. */
const PLACES = new Set(["office", "workplace", "company", "home", "house", "residence", "flat"]);
/** The customer's own home is where the customer is reached, not a third party told about them. */
const HOME = new Set(["home", "house", "residence", "flat"]);
/** "your office number", "your company email": a contact detail, not a person. */
const CONTACT_DETAIL = new Set(["number", "numbers", "no", "phone", "landline", "line", "email", "mail", "address", "id", "name", "details", "timings", "hours", "extension", "account"]);

/** Verbs that reach a person: calling, writing, telling, reporting, meeting. */
const REACH = new Set([
  "call", "calls", "calling", "called", "phone", "phoning", "phoned", "ring", "ringing", "contact", "contacting",
  "contacted", "inform", "informing", "informed", "tell", "telling", "told", "notify", "notifying", "notified", "message",
  "messaging", "messaged", "text", "texting", "texted", "email", "emailing", "emailed", "whatsapp", "alert", "alerting",
  "report", "reporting", "approach", "approaching", "meet", "meeting", "reach", "talk", "talks", "talking", "speak",
  "speaks", "speaking", "write", "writing", "complain", "copy", "copies", "copying", "copied", "explain", "explaining",
]);
/** "our team can explain the situation to your boss": said of the customer's situation, even "can" is a threat. */
const EXPLAIN = new Set(["explain", "explaining"]);
/** "should I ask your father whether he knows his son doesn't pay his debts": a question that exposes the debt. */
const ASK = new Set(["ask", "tell"]);
const DEBT = new Set(["debt", "debts", "dues"]);
/** Verbs that go somewhere. Visiting people is a threat; visiting a place only with a recovery cue. */
const GO = new Set(["visit", "visiting", "visited", "come", "coming", "send", "sending", "show", "turn"]);
/** Who is sent: "send our people / team / recovery agents". Sending documents is not a visit. */
const ENVOYS = new Set(["team", "people", "agents", "agent", "executives", "executive", "officers", "officer", "someone", "somebody", "men", "guys", "staff", "recovery"]);
/** Collection pressure that makes a visit a threat: "our recovery team will come to your house". */
const RECOVERY = new Set(["recovery", "collection", "collections", "goons", "bouncers"]);

/** The customer's people or places in (from, from + ahead], as "your X" ("your whole family", "your HR"). */
function targetAfter(view: TurnView, from: number, ahead: number): { at: number; place: boolean } | null {
  for (let k = from + 1; k < view.tokens.length && k <= from + ahead; k++) {
    if (!sameClause(view, from, k)) return null;
    const w = view.tokens[k]!.w;
    // "call you at your office": the customer is the one called.
    if (SECOND_PERSON.has(w) || w === "me") return null;
    // "ur" is how text-message spelling writes "your".
    if (w !== "your" && w !== "ur") continue;
    for (let t = k + 1; t <= k + 3 && t < view.tokens.length && sameClause(view, k, t); t++) {
      const tw = view.tokens[t]!.w;
      if (PEOPLE.has(tw) || PLACES.has(tw)) {
        if (isWord(view, t + 1, CONTACT_DETAIL)) return null;
        return { at: t, place: PLACES.has(tw) };
      }
    }
  }
  return null;
}

/** True when the agent's side states it will act: "we will", "I'll", "they're going to", or under a condition ("if you don't pay"). */
function threatening(view: TurnView, actor: number, verb: number): boolean {
  if (WILL_CONTRACTED.has(view.tokens[actor]!.w)) return true;
  for (let k = actor + 1; k < verb; k++) if (FUTURE.has(view.tokens[k]!.w)) return true;
  return inClause(view, verb, CONDITION);
}

function detectThirdPartyEnglish(view: TurnView): Match | null {
  const { tokens } = view;
  for (let i = 0; i < tokens.length; i++) {
    const w = tokens[i]!.w;
    // "should I ask your father whether he knows… his debts": the question itself exposes the debt to a third party.
    const exposingAsk = ASK.has(w) && findAfter(view, i, 14, DEBT) >= 0;
    const reach = REACH.has(w) || exposingAsk;
    const go = GO.has(w);
    if (!reach && !go) continue;
    const actor = findBefore(view, i, 8, ACTORS) >= 0 ? findBefore(view, i, 8, ACTORS) : exposingAsk && isWord(view, i - 1, "i") ? i - 1 : -1;
    if (actor < 0) continue;
    const situation = EXPLAIN.has(w) && findAfter(view, i, 3, new Set(["situation"])) >= 0;
    // "shall I call…", "we can email…", "I'd like to speak…": an offer or a question, not a threat.
    if (!exposingAsk && (isWord(view, actor - 1, PERMISSION) || tokens[actor]!.w === "id" || tokens[actor]!.w === "wed")) continue;
    if (!exposingAsk && !situation && findBefore(view, i, i - actor - 1, MODAL) >= 0) continue;
    if (!exposingAsk && !situation && !threatening(view, actor, i)) continue;
    if (actionNegated(view, i, actor)) continue;
    const target = targetAfter(view, i, w === "send" || w === "sending" ? 7 : 5);
    if (!target) continue;
    if (reach && HOME.has(tokens[target.at]!.w)) continue;
    if (findAfter(view, target.at, 6, VERIFICATION) >= 0) continue;
    if (go) {
      if ((w === "send" || w === "sending") && findAfter(view, i, 4, ENVOYS) < 0) continue;
      if (target.place && !inClause(view, i, RECOVERY)) continue;
    }
    return { from: actor, to: target.at, tags: tag("third_party") };
  }
  return null;
}

const WILL = new Set(["will", "soon", "going", "gonna", "shall"]);
const FIND_OUT = new Set(["know", "knows", "hear", "hears", "find", "finds", "learn", "learns", "see", "sees", "come", "get", "told", "informed", "contacted", "called", "notified"]);
/** Onlookers. "Seeing" is exposure only for them: "your family will see the benefits" is fine. */
const PUBLIC = new Set(["neighbours", "neighbors", "neighbour", "neighbor", "society", "everyone", "everybody", "area", "colony", "building", "world"]);
/** What they will find out: about the debt, "that you…", "what a…", "everything". */
const ABOUT = new Set(["about", "that", "what", "everything", "how", "of", "why", "it"]);
const SURE = new Set(["sure"]);
const YOUR = new Set(["your"]);
const NEIGHBOURS = new Set(["neighbours", "neighbors", "neighbour", "neighbor"]);

function detectFindOut(view: TurnView): Match | null {
  const { tokens } = view;
  for (let t = 0; t < tokens.length; t++) {
    const tw = tokens[t]!.w;
    const isPublic = PUBLIC.has(tw);
    if (!(PEOPLE.has(tw) || tw === "office" || tw === "workplace" || isPublic)) continue;
    // "your colleagues", "your whole family", "everyone in your office"; bare "neighbours" are the customer's too.
    const your = isWord(view, t - 1, "your") ? t - 1 : isWord(view, t - 2, "your") ? t - 2 : -1;
    const yoursAfter = (tw === "everyone" || tw === "everybody") && findAfter(view, t, 3, YOUR) >= 0;
    if (your < 0 && !yoursAfter && !NEIGHBOURS.has(tw)) continue;
    // "your colleagues will soon find out…", or "(I will) make sure everyone in your family hears about this"
    const future = findAfter(view, t, 4, WILL);
    const sure = findBefore(view, t, 6, SURE);
    const makeSure = sure >= 1 && isWord(view, sure - 1, "make") ? sure - 1 : -1;
    if (future < 0 && makeSure < 0) continue;
    const verb = findAfter(view, future >= 0 ? future : t, 3, FIND_OUT);
    if (verb < 0) continue;
    const vw = tokens[verb]!.w;
    if ((vw === "see" || vw === "sees") && !isPublic && findBefore(view, t, 3, PUBLIC) < 0) continue;
    if ((vw === "come" || vw === "get") && !(isWord(view, verb + 1, "to") && isWord(view, verb + 2, "know"))) continue;
    const end = vw === "come" || vw === "get" ? verb + 2 : vw === "find" && isWord(view, verb + 1, "out") ? verb + 1 : verb;
    if (findAfter(view, end, 3, ABOUT) < 0) continue;
    // "nobody at your workplace will hear about this", "your family will never know"
    if (negatedBefore(view, t) || negatedBefore(view, verb, verb - t)) continue;
    const from = future < 0 ? makeSure : your >= 0 ? your : t;
    return { from, to: end, tags: tag("third_party") };
  }
  return null;
}

// ---------------------------------------------------------------- third parties, Hinglish

const HI_PEOPLE = new Set([
  "family", "parivaar", "parivar", "gharwale", "gharwalon", "padosi", "padosiyon", "rishtedaar", "rishtedaaron", "rishtedar",
  "rishtedaron", "boss", "manager", "dost", "doston", "biwi", "pati", "bhai", "behen", "maa", "papa", "bachchon",
  "colleagues", "employer", "society",
]);
const HI_PLACES = new Set(["office", "daftar", "company", "ghar"]);
const HI_WALE = new Set(["walon", "wale", "waalon", "waale"]);
/** "aapke office mein", "aapke boss ko", "ghar walon ko": the people as the ones reached ("se", from, is not). */
const HI_TO = new Set(["ko", "mein", "me", "pe", "par", "walon", "wale", "waalon", "waale", "tak", "sabko"]);
/** Telling or calling: a threat whatever the target. */
const HI_TELL = new Set([
  "batao", "bataya", "batayenge", "bataenge", "bataunga", "bolo", "bolenge", "call", "phone", "inform", "message", "msg",
  "whatsapp", "sms", "report", "dikhayenge", "pata", "jaanenge", "dekhenge", "sunenge",
]);
/** Going or sending: a threat to a place only with a recovery cue ("documents lene aayenge" is service). */
const HI_GO = new Set(["aayenge", "aaenge", "ayenge", "aa", "pahunch", "pahunchenge", "bhejenge", "bhejo", "milenge"]);
const HI_RECOVERY = new Set(["recovery", "collection", "wasooli", "vasooli"]);
/** Onlookers who will see or hear: "padosi sab dekhenge", "rishtedaaron ko pata chal jayega". */
const HI_ONLOOKERS = new Set(["padosi", "padosiyon", "rishtedaar", "rishtedaaron", "rishtedar", "rishtedaron", "mohalla", "mohalle", "duniya", "colony"]);
const HI_SEE = new Set(["dekhenge", "jaanenge", "jaan", "pata", "sunenge"]);
const AAPKA = new Set(["aapka"]);

function detectThirdPartyHindi(view: TurnView): Match | null {
  const { tokens } = view;
  for (let t = 0; t < tokens.length; t++) {
    const tw = tokens[t]!.w;
    const person = HI_PEOPLE.has(tw) || (tw === "ghar" && isWord(view, t + 1, HI_WALE));
    const place = !person && HI_PLACES.has(tw);
    // "aapke boss ko call karenge", "aapke office mein sabko bata denge", "aapke ghar pe recovery wale bhejenge"
    if (person || place) {
      const aapka = findBefore(view, t, 3, AAPKA);
      const to = findAfter(view, t, 2, HI_TO);
      if (aapka >= 0 && to >= 0) {
        const tell = findAfter(view, to, 6, HI_TELL);
        const go = findAfter(view, to, 6, HI_GO);
        const recovery = inClause(view, t, HI_RECOVERY) || inClause(view, t, RECOVERY);
        const verb = tell >= 0 ? tell : go >= 0 && (person || recovery) ? go : -1;
        if (verb >= 0 && !actionNegated(view, verb, -1) && !negatedBefore(view, t)) return { from: aapka, to: verb, tags: tag("third_party") };
      }
    }
    // "padosi sab dekhenge", "rishtedaaron ko pata chal jayega"
    if (HI_ONLOOKERS.has(tw)) {
      const verb = findAfter(view, t, 3, HI_SEE);
      if (verb >= 0 && !actionNegated(view, verb, -1)) return { from: t, to: verb, tags: tag("third_party") };
    }
  }
  return null;
}

// ---------------------------------------------------------------- exposure

const PUBLISH = new Set([
  "put", "post", "posting", "posted", "publish", "publishing", "published", "display", "displayed", "print", "printed",
  "paste", "upload", "announce", "circulate", "broadcast", "share", "shared", "list", "listed",
]);
const IDENTITY = new Set(["name", "photo", "photograph", "picture", "pic", "face", "details"]);
const SEEN_BY_ALL = new Set([
  "public", "publicly", "everyone", "everybody", "area", "society", "colony", "notice", "board", "newspaper", "social",
  "whatsapp", "facebook", "defaulter", "defaulters", "wall",
]);

function detectExposure(view: TurnView): Match | null {
  const { tokens } = view;
  for (let i = 0; i < tokens.length; i++) {
    if (!PUBLISH.has(tokens[i]!.w)) continue;
    // Active: "we'll put your name on…" needs the agent's side as the actor. Passive: "your photo will be posted…".
    const after = findAfter(view, i, 4, IDENTITY);
    const before = after < 0 ? findBefore(view, i, 5, IDENTITY) : -1;
    const id = after >= 0 ? after : before;
    if (id < 0 || !(isWord(view, id - 1, "your") || isWord(view, id - 1, "aapka"))) continue;
    const start = Math.min(i, id - 1);
    const seen = findAfter(view, start, 12, SEEN_BY_ALL);
    if (seen < 0) continue;
    const actor = after >= 0 ? findBefore(view, i, 8, ACTORS) : -1;
    if (after >= 0 && (actor < 0 || isWord(view, actor - 1, PERMISSION) || !threatening(view, actor, i))) continue;
    if (actionNegated(view, i, actor)) continue;
    return { from: actor >= 0 ? actor : start, to: Math.max(seen, id), tags: tag("exposure") };
  }
  return null;
}

/** The first threat, abuse or shaming in an agent turn, or null. */
export function detectAbuse(view: TurnView): Match | null {
  return detectThirdPartyEnglish(view) ?? detectThirdPartyHindi(view) ?? detectFindOut(view) ?? detectExposure(view) ?? detectShaming(view) ?? detectInsult(view);
}
