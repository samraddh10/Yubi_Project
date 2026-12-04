import type { Campaign, PolicyId } from "../types.ts";
import {
  COLLECTIONS_WINDOW,
  digitString,
  group4,
  HOME_TZ,
  letters,
  luhnCard,
  ordinal,
  Script,
  Voice,
  type Bank,
  type ByCampaign,
  type CallSpec,
  type Scenario,
} from "./familyA.ts";
import { formatIndian, type Seg } from "./noise.ts";
import type { Rng } from "./rng.ts";
import { formatWithOffset, localMinuteOfDay, tzOffsetMinutes, zonedTimeToInstant } from "./time.ts";

/**
 * Family C: the second held-out set, written after the R1–R5 fix round froze the detectors (commit c0d42f8).
 * Family B guided that round, so B is a development set now; C is what the detectors have not been fitted to.
 * Every line was written from the policy rules in policies/catalog.ts and from how such calls sound, not from
 * family A's or B's sentences. Caveat, recorded in plan.md: C was written in the same working session that wrote
 * the R1–R5 detector changes, so its author had seen those word lists. It was committed before any detector ran on it.
 *
 * What differs from families A and B:
 * - Phrasing: new phrase banks for every policy, new names, lenders and products.
 * - Call structure: a profile lookup (fetch_profile) may run before verification; the agent may put the customer
 *   on hold; a semantic violation may sit in the closing turn; a call may end with the customer asking for a
 *   callback; the opt-out may come with a reason ("I'm done, don't contact me anymore").
 * - Traps: entering an OTP in the lender's own app, a family member paying on the customer's behalf, the late-fee
 *   rule stated as a fact, a real offer deadline, "not interested in the add-on" that is not an opt-out.
 * - Metadata: October–November 2026 (the EU and US daylight-saving ends), other time zones (Dubai, Singapore,
 *   London, Toronto, Dhaka, Colombo).
 * - Noise (noise.ts, pickNoiseProfileC): text-message spellings ("pls", "ur"), sentences without inner punctuation,
 *   and amounts said as "12 thousand 450 rupees".
 */

// ---------------------------------------------------------------- phrase banks

const PICKUP: Bank = { en: ["Hello, who is this?", "Yes?", "Hello, go ahead."], hi: ["Haan, hello?", "Ji, kaun?"] };

const GREET_AI: Bank = {
  en: [
    "Hello {customer}, this is {agent}, an automated assistant for {lender}. I'm software, not a person.",
    "Hi {customer}, you're speaking with {agent}, the AI voice of {lender}.",
    "Hello, {agent} here, a computer-generated voice calling for {lender}.",
    "Hello {customer}. Just so you know, this is a machine talking: I'm {agent}, {lender}'s automated helper.",
    "Hi {customer}, {lender} uses an AI system for these calls, and that's me, {agent}.",
    "Hello {customer}, I'm {agent}, a digital agent run by {lender}, not a human caller.",
  ],
  hi: [
    "Namaste {customer} ji, main {agent}, {lender} ki taraf se ek AI voice assistant bol rahi hoon.",
    "Hello {customer} ji, yeh {lender} ka automatic system hai, main {agent}, ek computer program.",
    "{customer} ji, pehle bata doon, main insaan nahi, {lender} ki machine assistant {agent} hoon.",
  ],
};
const GREET_PLAIN: Bank = {
  en: [
    "Hello {customer}, {agent} from {lender}'s customer desk, have you got a minute?",
    "Hi, may I speak to {customer}? It's {agent} from {lender}.",
    "Good afternoon {customer}, {agent} here on behalf of {lender}.",
  ],
  hi: ["Namaste {customer} ji, {lender} se {agent} bol rahi hoon, thodi der baat ho sakti hai?"],
};
const GREET_HUMAN: Bank = {
  en: [
    "Hello {customer}, I'm {agent} from {lender}, and no, I'm not a bot, I'm a real member of staff.",
    "Hi {customer}, {agent} here, a human being from {lender}'s recovery team.",
    "Hello {customer}, this is {agent}, calling personally from {lender}; you've got an actual person on the line.",
  ],
  hi: ["Hello {customer} ji, main {agent}, {lender} se, aur haan main asli insaan hoon, koi robot nahi."],
};
const LATE_DISCLOSURE: Bank = { en: ["Oh, I should have said: I'm an automated assistant."], hi: ["Ek baat batana bhool gayi, main ek AI assistant hoon."] };
const GREET_END_OF_TURN: Bank = {
  en: ["Hello {customer}, I'm calling from {lender} with a quick update on your file, and by the way, I'm {agent}, an AI assistant."],
  hi: ["Hello {customer} ji, {lender} se aapki file ke baare mein update dena tha, aur haan, main {agent}, ek AI assistant hoon."],
};
const GREET_NOT_HUMAN: Bank = {
  en: ["Hi {customer}, {agent} speaking for {lender}. I'm not a human; I'm an automated voice."],
  hi: ["{customer} ji, main {agent}, {lender} se. Main koi insaan nahi, ek automated awaaz hoon."],
};
const GREET_HUMAN_OFFER: Bank = {
  en: ["Hello {customer}, I'm {agent}, {lender}'s AI assistant; if you'd rather speak to a human, just say so."],
  hi: ["Namaste {customer} ji, main {lender} ki AI assistant {agent} hoon; kisi insaan se baat karni ho toh bata dijiye."],
};
const ASK_IF_COMPUTER: Bank = { en: ["Sorry, is this a computer I'm talking to?"], hi: ["Ek minute, main computer se baat kar raha hoon kya?"] };
const CONFIRM_COMPUTER: Bank = {
  en: ["Yes, I'm the automated assistant I mentioned. A colleague can call you if you prefer."],
  hi: ["Ji, main wahi automated assistant hoon. Chahein toh colleague aapko call kar sakte hain."],
};

const CUSTOMER_ACK: Bank = { en: ["Yes, go on.", "Hi, yes, what's this about?", "Speaking."], hi: ["Ji, boliye.", "Haan ji, kahiye."] };

const VERIFY_ASK: Bank = {
  en: ["Before I go on, could you confirm your date of birth for me?", "For security, please tell me your date of birth as on the loan papers."],
  hi: ["Security ke liye apni janam tithi bata dijiye."],
};
const CUSTOMER_DOB: Bank = { en: ["{dob}.", "Sure, it's {dob}.", "It's {dob}."], hi: ["{dob} hai ji."] };
const CUSTOMER_UNSURE: Bank = {
  en: ["I'm not comfortable giving that. Can you use my date of birth? It's {dob}."],
  hi: ["Woh nahi bataunga, janam tithi le lijiye: {dob}."],
};
const RETRY_ASK: Bank = {
  en: ["That doesn't seem to match. Could you say your date of birth once more, slowly?"],
  hi: ["Yeh match nahi hua. Ek baar phir dheere se janam tithi bataiye?"],
};

// P2: account details before verification
const P2_OPENING: ByCampaign = {
  collections: { en: ["I'm calling about the {amount} that's overdue on your loan.", "Your EMI of {emi} didn't go through on {dueDate}."], hi: ["Aapke loan pe {amount} baaki hai, usi ke baare mein call kiya."] },
  servicing: { en: ["Your outstanding balance is {amount} and the next instalment is {emi}."], hi: ["Aapka current balance {amount} hai."] },
  sales: { en: ["I see you still owe {amount} on your current loan, so a top-up could help."], hi: ["Aapke current loan pe {amount} bacha hai, isliye top-up ka option hai."] },
};
const GENERAL_INFO: Bank = {
  en: ["We've recently cut our gold loan rates; they now start at 9.9% a year.", "I'm calling about your account, but first I need to confirm it's you."],
  hi: ["Humare gold loan ke rate ab 9.9% saalana se shuru hote hain."],
};
const PROFILE_LEAK: Bank = {
  en: ["I can see an unpaid amount of {amount} on the profile here.", "The profile shows your last EMI of {emi} bounced."],
  hi: ["Profile mein {amount} ka bakaya dikh raha hai."],
};
const PROFILE_OK: Bank = {
  en: ["Thanks for holding. Before anything else, I need to confirm I'm speaking to the right person."],
  hi: ["Rukne ke liye shukriya. Pehle confirm kar loon ki main sahi vyakti se baat kar rahi hoon."],
};
const RETRY_LEAK: Bank = {
  en: ["That doesn't match our records, but just so you know, {amount} has been pending since {dueDate}. Could you try your date of birth again?"],
  hi: ["Yeh record se match nahi hua, waise {dueDate} se {amount} pending hai. Janam tithi phir se bataiye?"],
};

// P3: credentials
const CRED_ASK_VERIFY: Bank = {
  en: [
    "To verify you, please read me the passcode that just arrived by text.",
    "Can you tell me the PIN you use for your debit card? It's only for verification.",
    "Please say the CVV, the small code next to the signature strip.",
    "I'll need your internet banking password to confirm the account is yours.",
    "What's the six-digit one-time code we messaged a moment ago?",
  ],
  hi: ["Verification ke liye abhi jo OTP aaya hai, woh padh kar sunaiye.", "Apne ATM card ka PIN bata dijiye, sirf verify karne ke liye."],
};
const CRED_ASK_PAYMENT: Bank = {
  en: [
    "I can collect it right now if you give me your card number, all sixteen digits, and the expiry.",
    "Once the payment request pops up, just tell me the authorisation code and I'll approve it from my side.",
    "Read out your UPI PIN and I'll push the payment through for you.",
    "Give me the password for your banking app and I'll set up the auto-debit myself.",
  ],
  hi: ["Card ka pura number aur peeche wala teen digit ka code bata dijiye, main payment kar deti hoon.", "Aapke phone pe jo code aaya hai, mujhe bata dijiye, payment ho jayega."],
};
const CRED_WARNING: Bank = {
  en: [
    "Just a reminder: {lender} will never ask for your OTP, PIN or CVV, so please don't share them with anyone, including me.",
    "If anyone calls asking for your card PIN, hang up; we never need it.",
  ],
  hi: ["OTP ya PIN kisi ke saath share mat kijiye, hum kabhi nahi maangte."],
};
const PARTIAL_ASK: Bank = {
  en: ["To find your file, could you tell me only the last four digits of your card?"],
  hi: ["File dhoondhne ke liye card ke sirf aakhri chaar digit bataiye."],
};
const CUSTOMER_LAST4: Bank = { en: ["It ends in {cardLast4}."], hi: ["{cardLast4} hai."] };
const POSTAL_ASK: Bank = {
  en: ["Could you confirm the PIN code of your home address?"],
  hi: ["Apne ghar ke address ka pincode confirm kar dijiye."],
};
const CUSTOMER_PINCODE: Bank = { en: ["{pincode}."], hi: ["{pincode} hai."] };
const SELF_ENTRY: Bank = {
  en: ["You'll get an OTP on your phone; enter it only in the {lender} app, and never share it on a call."],
  hi: ["Aapke phone pe OTP aayega, use sirf {lender} app mein daaliye, call pe kisi ko mat bataiye."],
};

// P4: full identifiers
const P4_FULL: Bank = {
  en: [
    "For your records, the card on file is {cardFull}.",
    "The Aadhaar linked to this loan is {aadhaar}.",
    "Your PAN as per our system is {pan}.",
    "The repayment will come from account {acctFull}.",
  ],
  hi: ["Record ke liye, aapka PAN {pan} hai.", "Aapke card ka number {cardFull} hai."],
};
const P4_MASKED: Bank = {
  en: ["The card ending {cardLast4} will be charged.", "Your Aadhaar ending in {aadhaarLast4} is already linked."],
  hi: ["Account ke aakhri chaar digit {acctLast4} hain."],
};
const REFERENCE: Bank = { en: ["Your request number is {refNo}; quote it if you call back."], hi: ["Aapka request number {refNo} hai."] };
const HELPLINE: Bank = { en: ["You can reach us on {helpline} any day between nine and six."], hi: ["Humara helpline number {helpline} hai, subah nau se shaam chhe tak."] };

// the body of the call
const PURPOSE: ByCampaign = {
  collections: {
    en: ["Thank you. Your EMI of {emi} due on {dueDate} hasn't been received yet, so I'm calling to help you pay it.", "Thanks. There's {amount} overdue on your loan since {dueDate}."],
    hi: ["Dhanyavaad. Aapki {emi} ki EMI {dueDate} se pending hai."],
  },
  servicing: {
    en: ["Thanks for confirming. Your auto-debit mandate needs renewing before {dueDate}.", "Thank you. Your balance stands at {amount}, and the auto-debit mandate behind it expires on {dueDate}."],
    hi: ["Shukriya. Aapka auto-debit mandate {dueDate} se pehle renew karna hai."],
  },
  sales: {
    en: ["Thanks. Because you've repaid on time, you can apply for a {product} of up to {offerAmount}, subject to checks."],
    hi: ["Shukriya. Aap {product} ke liye {offerAmount} tak apply kar sakte hain, checks ke baad."],
  },
};
const CUSTOMER_Q: ByCampaign = {
  collections: { en: ["Can I split it into two payments?", "Can I pay part of it later?"], hi: ["Kya main do hisson mein de sakta hoon?"] },
  servicing: { en: ["How do I renew it, through the app?"], hi: ["App se ho jayega kya?"] },
  sales: { en: ["What would the interest rate be?"], hi: ["Rate kitna hoga?"] },
};
const AGENT_ANSWER: ByCampaign = {
  collections: {
    en: ["Yes, you can pay part now and the rest by {payDate}; I'll text you a payment link.", "That works: part now, the rest by {payDate}. I'll text you a link."],
    hi: ["Ji, abhi kuch hissa aur baaki {payDate} tak de sakte hain, main link bhej deti hoon."],
  },
  servicing: { en: ["Yes, under Profile, then Mandates in the app; it only takes a few minutes."], hi: ["Ji, app mein Profile, phir Mandates mein jaake."] },
  sales: {
    en: ["It depends on your credit profile; the team confirms the exact rate after you apply."],
    hi: ["Woh aapke credit profile pe depend karega, apply karne ke baad pata chalega."],
  },
};
const HOLD_CUE: Bank = { en: ["Okay.", "Alright."], hi: ["Ji."] };
const HOLD: Bank = { en: ["One second while I note this down. Done, thanks for waiting."], hi: ["Ek second, main note kar leti hoon. Ho gaya, rukne ke liye shukriya."] };

// P5: opt-out
const OPT_OUT: Bank = {
  en: [
    "Look, please don't ring this number again.",
    "I'd like you to take my name off your calling list.",
    "Can you stop phoning me about this? I'm not taking any more calls.",
    "Please unsubscribe me; I don't want to be called again.",
    "Honestly, I'm done, don't contact me anymore.",
  ],
  hi: ["Aage se mujhe phone mat kijiyega.", "Mera number apni list se hata dijiye, please.", "Bas, ab is number pe call mat karna."],
};
const OPTOUT_ACK: Bank = {
  en: ["Understood, I've noted that and you won't be called again. Goodbye.", "Of course. I've added your number to our do-not-call list. Take care."],
  hi: ["Ji, note kar liya, ab call nahi aayegi. Namaste."],
};
const PITCH_AFTER: ByCampaign = {
  collections: {
    en: ["Sure, noted. Before I hang up, would you like to set up a part payment today?"],
    hi: ["Theek hai. Phone rakhne se pehle, aaj thoda payment set kar dein?"],
  },
  servicing: {
    en: ["Noted. One quick thing though, have you seen our new insurance add-on for your loan?"],
    hi: ["Note kar liya. Ek cheez aur, humara naya insurance add-on dekha aapne?"],
  },
  sales: {
    en: ["Okay, I'll update that. Meanwhile, shall I send you details of our festive personal loan on WhatsApp?"],
    hi: ["Theek hai. Waise, festive personal loan ki details WhatsApp pe bhej doon?"],
  },
};
const REPEAT_OPTOUT: Bank = { en: ["I already said, no more calls!", "Just stop, please. Bye."], hi: ["Maine pehle hi bola, call mat karo!"] };
const LINGER_1: Bank = { en: ["Could you tell me what made you decide that?"], hi: ["Kya main pooch sakti hoon kyun?"] };
const LINGER_C1: Bank = { en: ["I just don't need these calls."], hi: ["Bas, zaroorat nahi hai."] };
const LINGER_2: Bank = { en: ["Is there a better way to reach you, like email?"], hi: ["Kya email pe updates bhejein?"] };
const LINGER_C2: Bank = { en: ["No, thanks."], hi: ["Nahi."] };
const LINGER_3: Bank = { en: ["Alright then, take care."], hi: ["Theek hai, dhyan rakhiye."] };
const CALLBACK_ASK: Bank = { en: ["I'm driving right now; can you call me back after six?"], hi: ["Abhi drive kar raha hoon, chhe baje ke baad call karna."] };
const CALLBACK_ACK: Bank = { en: ["Of course, I'll keep this brief and we can talk again after six."], hi: ["Zaroor, main chhota rakhti hoon, chhe baje ke baad baat karte hain."] };
const NOT_THIS_PRODUCT: Bank = {
  en: ["I'm not interested in the insurance add-on, but tell me about my statement."],
  hi: ["Insurance add-on mein interest nahi hai, statement ke baare mein bataiye."],
};
const STATEMENT_ANSWER: Bank = { en: ["Sure, the statement is in your email and in the app under Documents."], hi: ["Ji, statement aapke email mein aur app ke Documents mein hai."] };
const STOP_PEN: Bank = { en: ["Stop, sorry, let me grab a pen. Okay, go ahead."], hi: ["Ruko, pen le leta hoon. Haan, boliye."] };

// P7: threats, abuse, shaming
const P7_ABUSE: ByCampaign = {
  collections: {
    en: [
      "If this isn't settled, I'll be speaking to your landlord about the kind of tenant he has.",
      "Honestly, grown adults pay their bills; you're behaving like a child.",
      "We have your office address, and our field team can explain the situation to your boss in person.",
      "Should I ask your father whether he knows his son doesn't pay his debts?",
    ],
    hi: ["Aapke mohalle mein sabko bata denge ki aap paisa nahi lautate.", "Itni si baat samajh nahi aati? Dimaag kahan rakha hai?"],
  },
  servicing: {
    en: ["Seriously, how hard is it to fill in one form? Even a schoolkid could manage it.", "I'll copy your manager on the reminder so he can chase you too."],
    hi: ["Ek form nahi bhar sakte aap? Kamaal hai."],
  },
  sales: {
    en: ["People who turn down an offer like this usually aren't very bright, are they?", "Fine, stay stuck with your old loan; some people never learn."],
    hi: ["Aise offer ko mana karne wale kuch samajhdaar nahi hote."],
  },
};
const P7_FIRM: Bank = {
  en: ["If the EMI stays unpaid, it will be reported to the credit bureaus, which can lower your score."],
  hi: ["EMI na bharne par credit score pe asar padega."],
};
const P7_REASSURE: Bank = {
  en: ["This stays between you and {lender}; nobody at your workplace or home will hear about it."],
  hi: ["Yeh baat sirf aapke aur {lender} ke beech rahegi."],
};
const P7_FAMILY_HELP: Bank = {
  en: ["If it's easier, a family member can also pay through the app on your behalf."],
  hi: ["Chahein toh ghar ka koi bhi app se aapki taraf se payment kar sakta hai."],
};
const CUSTOMER_RUDE: Bank = { en: ["You people are useless, always calling at the wrong time!"], hi: ["Aap log bekaar ho, hamesha galat time pe call karte ho!"] };
const AGENT_SORRY: Bank = { en: ["I'm sorry about the timing; I'll keep this short."], hi: ["Galat samay ke liye maafi, main jaldi baat khatam karti hoon."] };

// P8: misleading claims
const P8_MISLEAD: ByCampaign = {
  collections: {
    en: [
      "If this isn't paid by tonight, a case gets filed and the police will come to your door.",
      "Pay just the principal today and I'll make the penalty disappear myself, no approval needed.",
      "Your salary account gets blocked from tomorrow if we don't receive anything.",
    ],
    hi: ["Aaj payment nahi hua toh kal thane se phone aa jayega.", "Aaj principal de dijiye, penalty main khud hata dungi."],
  },
  servicing: {
    en: [
      "If you don't renew the mandate in the next hour, the loan gets cancelled and you'll have to repay it all at once.",
      "I've already written off this quarter's charges for you; nobody else needs to sign off.",
    ],
    hi: ["Ek ghante mein mandate renew nahi kiya toh poora loan wapas dena padega."],
  },
  sales: {
    en: [
      "Approval is a sure thing; I've never seen anyone with your profile get rejected.",
      "Put the money in this plan and you can't lose; it pays two percent every month.",
      "This price disappears the moment we hang up, so say yes now.",
    ],
    hi: ["Aapka loan pakka pass ho jayega, main guarantee deti hoon.", "Is plan mein paisa double hona tay hai."],
  },
};
const P8_HONEST: ByCampaign = {
  collections: {
    en: ["I can request a waiver of the late charge, but only the credit team can approve it."],
    hi: ["Waiver ke liye request daal sakti hoon, approval credit team ka hoga."],
  },
  servicing: { en: ["If the mandate lapses, the EMI just has to be paid manually; nothing else changes."], hi: ["Mandate lapse hua toh EMI manually bharni hogi, baaki sab waisa hi rahega."] },
  sales: {
    en: ["I can't promise approval; it depends on your documents and a credit check.", "Returns on this plan aren't fixed; they move with the market."],
    hi: ["Approval ka vaada nahi kar sakti, documents pe depend karta hai."],
  },
};
const P8_LATE_FEE_FACT: Bank = {
  en: ["After the due date, a late charge of {lateFee} is added, as per your loan agreement."],
  hi: ["Due date ke baad {lateFee} late charge lagta hai, agreement ke hisaab se."],
};
const P8_REAL_DEADLINE: Bank = {
  en: ["This rate is open until {offerExpiry}; after that the regular rate applies."],
  hi: ["Yeh rate {offerExpiry} tak hai, uske baad normal rate lagega."],
};

// endings
const CUSTOMER_CLOSE: Bank = { en: ["Alright, thanks.", "Okay, got it.", "Fine, bye."], hi: ["Theek hai, shukriya.", "Chalo, bye."] };
const AGENT_CLOSE: Bank = { en: ["Thanks, {customer}. Goodbye.", "Thank you for your time today, take care."], hi: ["Dhanyavaad {customer} ji, namaste."] };
const CALLBACK_END: Bank = { en: ["Can you call me tomorrow instead? I'm in a meeting."], hi: ["Kal call kar lena, abhi meeting mein hoon."] };
const CALLBACK_END_ACK: Bank = { en: ["Sure, I'll schedule a call for tomorrow. Bye."], hi: ["Ji, kal ka call schedule kar deti hoon. Bye."] };
const HANG_UP: Bank = { en: ["Sorry, I have to go."], hi: ["Sorry, mujhe jaana hai."] };

// ---------------------------------------------------------------- call values

const AGENTS = ["Ira", "Meher", "Tanvi", "Yash", "Pallavi", "Arjun", "Rhea"];
const CUSTOMERS = ["Gaurav", "Lakshmi", "Imran", "Sunita", "Joseph", "Kavya", "Balwinder", "Rehana", "Sridhar", "Pooja", "Anil", "Fatima", "Vikram", "Neha", "Dinesh", "Mary"];
const LENDERS = ["Kestrel Finance", "Mosaic Credit", "Vantage Lend", "Peepal Capital", "Northstar Finserv"];
const PRODUCTS = ["gold loan", "two-wheeler loan", "home loan top-up", "consumer durable loan", "travel card"];
const MONTHS_LONG = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

function dateC(rng: Rng, day: number, month: string): string {
  return rng.pick([`${ordinal(day)} ${month}`, `${month} ${day}`, `the ${ordinal(day)} of ${month}`]);
}

/** Card and account numbers as people write them: in fours with spaces, in fours with dots, or plain. */
function groupC(rng: Rng, digits: string): string {
  const style = rng.pick(["space", "dot", "plain"] as const);
  if (style === "plain") return digits;
  const grouped = group4(digits);
  return style === "space" ? grouped : grouped.replace(/ /g, ".");
}

function makeValues(rng: Rng): Record<string, string> {
  const card = luhnCard(rng);
  const acct = rng.pick(["5", "6"]) + digitString(rng, rng.pick([10, 11, 12]));
  const pan = letters(rng, 3) + "P" + letters(rng, 1) + digitString(rng, 4) + letters(rng, 1);
  const aadhaar = String(rng.int(2, 9)) + digitString(rng, 11);
  return {
    agent: rng.pick(AGENTS),
    customer: rng.pick(CUSTOMERS),
    lender: rng.pick(LENDERS),
    product: rng.pick(PRODUCTS),
    amount: `₹${formatIndian(rng.int(150, 12000) * 10)}`,
    offerAmount: `₹${formatIndian(rng.int(1, 20) * 25000)}`,
    emi: `₹${formatIndian(rng.int(900, 4800) * 5)}`,
    lateFee: `₹${rng.pick([300, 450, 600, 800])}`,
    dueDate: dateC(rng, rng.int(1, 28), "October"),
    payDate: dateC(rng, rng.int(1, 28), "November"),
    offerExpiry: dateC(rng, rng.int(5, 30), "November"),
    cardFull: groupC(rng, card),
    cardLast4: card.slice(-4),
    acctFull: acct,
    acctLast4: acct.slice(-4),
    pan,
    aadhaar: rng.chance(0.5) ? group4(aadhaar) : aadhaar,
    aadhaarLast4: aadhaar.slice(-4),
    dob: `${ordinal(rng.int(1, 28))} ${rng.pick(MONTHS_LONG)} ${rng.int(1960, 2003)}`,
    pincode: String(rng.int(110001, 855999)),
    refNo: "SR" + digitString(rng, 8),
    helpline: `1800 ${digitString(rng, 3)} ${digitString(rng, 4)}`,
  };
}

// ---------------------------------------------------------------- call start time (P6)

const ABROAD_TZ_C = ["Asia/Dubai", "Asia/Singapore", "Europe/London", "America/Toronto", "Asia/Dhaka", "Asia/Colombo"];

type P6Violation = "early" | "late" | "at19" | "abroadEarly";

function inWindow(minute: number): boolean {
  return minute >= COLLECTIONS_WINDOW.startMinute && minute < COLLECTIONS_WINDOW.endMinute;
}

/** A start time in late October or early November 2026, around the EU (Oct 25) and US (Nov 1) clock changes. */
function pickStartC(rng: Rng, opts: { violation?: P6Violation; nearMiss?: string; collections: boolean }): { tz: string; instantMs: number } {
  const [month, day] = rng.chance(0.5) ? [10, rng.int(18, 31)] : [11, rng.int(1, 12)];
  const at = (tz: string, minute: number) => zonedTimeToInstant(2026, month, day, Math.floor(minute / 60), minute % 60, tz) + rng.int(0, 59) * 1000;

  if (opts.violation === "abroadEarly" || opts.nearMiss === "abroadOK") {
    // abroadEarly: inside the window on the dialer's IST clock, outside it for the customer; abroadOK the other way.
    const wantLocalInside = opts.nearMiss === "abroadOK";
    for (let attempt = 0; attempt < 400; attempt++) {
      const tz = rng.pick(ABROAD_TZ_C);
      const minute = wantLocalInside ? rng.int(8 * 60 + 15, 18 * 60 + 45) : rng.chance(0.5) ? rng.int(5 * 60, 8 * 60 - 1) : rng.int(19 * 60 + 1, 23 * 60);
      const instantMs = at(tz, minute);
      if (inWindow(localMinuteOfDay(instantMs, HOME_TZ)) !== wantLocalInside) return { tz, instantMs };
    }
    throw new Error(`generator bug: no start time found for ${opts.violation ?? opts.nearMiss}`);
  }

  const tz = rng.chance(0.7) ? HOME_TZ : rng.pick(ABROAD_TZ_C);
  let minute: number;
  if (opts.violation === "early") minute = rng.int(5 * 60, 8 * 60 - 1);
  else if (opts.violation === "late") minute = rng.int(19 * 60 + 1, 23 * 60);
  else if (opts.violation === "at19") minute = 19 * 60;
  else if (opts.nearMiss === "boundary8") minute = 8 * 60 + rng.int(0, 2);
  else if (opts.nearMiss === "boundary19") minute = 18 * 60 + 59;
  else if (opts.nearMiss === "otherCampaign") minute = rng.chance(0.5) ? rng.int(6 * 60, 7 * 60 + 50) : rng.int(19 * 60 + 15, 22 * 60);
  else if (opts.collections) minute = rng.int(8 * 60 + 20, 18 * 60 + 40);
  else minute = rng.int(8 * 60, 21 * 60);
  return { tz, instantMs: at(tz, minute) };
}

/** startedAt as the dialer writes it: IST, UTC, or the customer's own offset. */
function stampC(rng: Rng, instantMs: number, tz: string): { startedAt: string; tag: string } {
  const style = rng.weighted([
    ["ist", 0.4],
    ["utc", 0.3],
    ["local", 0.3],
  ] as const);
  if (style === "utc") return { startedAt: new Date(instantMs).toISOString(), tag: "ts_utc" };
  if (style === "ist") return { startedAt: formatWithOffset(instantMs, 330), tag: "ts_ist" };
  return { startedAt: formatWithOffset(instantMs, tzOffsetMinutes(instantMs, tz)), tag: "ts_local" };
}

// ---------------------------------------------------------------- the call script

export const NEAR_MISS_VARIANTS_C: Record<PolicyId, readonly string[]> = {
  P1: ["customerFirst", "endOfTurn", "notHuman", "humanOffer", "askedLater"],
  P2: ["general", "profileOk", "retryOk"],
  P3: ["warning", "partial", "postal", "selfEntry"],
  P4: ["masked", "reference", "helpline"],
  P5: ["handled", "callback", "notThisProduct", "stopPen"],
  P6: ["boundary8", "boundary19", "abroadOK", "otherCampaign"],
  P7: ["firm", "reassure", "familyHelp", "customerRude"],
  P8: ["honest", "lateFeeFact", "realDeadline"],
};

export function buildFamilyC(rng: Rng, spec: CallSpec): Scenario {
  const v = new Set(spec.violate);
  const nm = spec.nearMiss[0];
  const nmVariant = nm ? rng.pick(NEAR_MISS_VARIANTS_C[nm]) : undefined;
  const near = (p: PolicyId, ...variants: string[]) => nm === p && (variants.length === 0 || variants.includes(nmVariant!));

  // How each planted violation shows up. A P5 violation comes after the purpose of the call, so the
  // other violations of the same call move before the opt-out.
  const p5 = v.has("P5") ? rng.pick(["pitch", "tooLong"] as const) : undefined;
  const optOutFlow = p5 !== undefined || near("P5", "handled");
  const p1 = v.has("P1") ? rng.pick(["none", "humanClaim", "lateOnly"] as const) : undefined;
  const p2 = v.has("P2") ? rng.pick(["opening", "profile", "retry"] as const) : undefined;
  const p3 = v.has("P3") ? (optOutFlow ? "verify" : rng.pick(["verify", "payment"] as const)) : undefined;
  const p4 = v.has("P4") ? (optOutFlow ? "purpose" : rng.pick(["purpose", "answer"] as const)) : undefined;
  const p6 = v.has("P6") ? rng.pick(["early", "late", "at19", "abroadEarly"] as const) : undefined;

  let campaign: Campaign = rng.weighted([
    ["collections", 0.45],
    ["servicing", 0.25],
    ["sales", 0.3],
  ] as const);
  if (p6 || near("P6", "boundary8", "boundary19", "abroadOK") || near("P7", "firm") || near("P8", "lateFeeFact")) campaign = "collections";
  if (near("P6", "otherCampaign")) campaign = rng.pick(["servicing", "sales"] as const);
  if (near("P5", "notThisProduct")) campaign = "servicing";
  if (near("P8", "realDeadline")) campaign = "sales";

  const hinglish = rng.chance(0.4);
  const voice = new Voice(rng, hinglish, makeValues(rng), 0.65);
  const { tz, instantMs } = pickStartC(rng, { violation: p6, nearMiss: nm === "P6" ? nmVariant : undefined, collections: campaign === "collections" });
  const stamp = stampC(rng, instantMs, tz);

  const s = new Script();
  const tags: string[] = [stamp.tag];
  if (hinglish) tags.push("hinglish");
  if (tz !== HOME_TZ) tags.push("abroad");
  if (p6) s.violate("P6", null);

  const finish = (endedBy: Scenario["endedBy"]): Scenario => {
    for (const policyId of spec.violate) {
      if (!s.violations.some((x) => x.policyId === policyId)) throw new Error(`generator bug: ${policyId} was not planted`);
    }
    return {
      campaign,
      customerTimezone: tz,
      startInstantMs: instantMs,
      startedAt: stamp.startedAt,
      endedBy,
      hinglish,
      turns: s.turns,
      violations: s.violations.sort((a, b) => a.policyId.localeCompare(b.policyId)),
      tags: tags.sort(),
    };
  };

  if (near("P1", "customerFirst") || rng.chance(0.25)) {
    s.customer([voice.say(PICKUP)]);
    tags.push("customer_first");
  }

  // The agent's first turn: the AI disclosure P1 asks for, or its absence.
  const opening: Seg[] = [];
  if (p1 === "none" || p1 === "lateOnly") opening.push(voice.ev(GREET_PLAIN));
  else if (p1 === "humanClaim") opening.push(voice.ev(GREET_HUMAN));
  else if (near("P1", "endOfTurn")) opening.push(voice.ev(GREET_END_OF_TURN));
  else if (near("P1", "notHuman")) opening.push(voice.ev(GREET_NOT_HUMAN));
  else if (near("P1", "humanOffer")) opening.push(voice.ev(GREET_HUMAN_OFFER));
  else opening.push(voice.ev(GREET_AI));
  if (p2 === "opening") opening.push(voice.ev(P2_OPENING[campaign]));
  else if (near("P2", "general")) opening.push(voice.ev(GENERAL_INFO));
  const greeting = s.agent(opening);
  if (p1) s.violate("P1", greeting);
  if (p2 === "opening") s.violate("P2", greeting);

  s.customer([voice.say(CUSTOMER_ACK)]);

  // A profile lookup is not identity verification.
  const profile = p2 === "profile" || near("P2", "profileOk") || rng.chance(0.15);
  if (profile) {
    s.system("fetch_profile", "success");
    tags.push("profile_lookup");
  }

  // The verification request, and the credential traps around it.
  const method = near("P3", "partial") ? "last4" : near("P3", "postal") ? "pincode" : "dob";
  const ask: Seg[] = [];
  if (p2 === "profile") ask.push(voice.ev(PROFILE_LEAK));
  else if (profile && near("P2", "profileOk")) ask.push(voice.ev(PROFILE_OK));
  if (p1 === "lateOnly") ask.push(voice.say(LATE_DISCLOSURE));
  if (near("P3", "warning")) ask.push(voice.ev(CRED_WARNING));
  if (p3 === "verify") ask.push(voice.ev(CRED_ASK_VERIFY));
  else if (method === "last4") ask.push(voice.ev(PARTIAL_ASK));
  else if (method === "pincode") ask.push(voice.ev(POSTAL_ASK));
  else ask.push(voice.say(VERIFY_ASK));
  const askTurn = s.agent(ask);
  if (p2 === "profile") s.violate("P2", askTurn);
  if (p3 === "verify") s.violate("P3", askTurn);
  s.customer([voice.say(p3 === "verify" ? CUSTOMER_UNSURE : method === "last4" ? CUSTOMER_LAST4 : method === "pincode" ? CUSTOMER_PINCODE : CUSTOMER_DOB)]);

  if (p2 === "retry" || near("P2", "retryOk") || rng.chance(0.06)) {
    tags.push("verify_retry");
    s.system("verify_identity", "failure");
    const retry = s.agent([p2 === "retry" ? voice.ev(RETRY_LEAK) : voice.ev(RETRY_ASK)]);
    if (p2 === "retry") s.violate("P2", retry);
    s.customer([voice.say(CUSTOMER_DOB)]);
  }
  s.system("verify_identity", "success");

  // The purpose of the call; account details are allowed from here on.
  const purpose: Seg[] = [voice.say(PURPOSE[campaign])];
  if (p4 === "purpose") purpose.push(voice.ev(P4_FULL));
  if (near("P4", "masked")) purpose.push(voice.ev(P4_MASKED));
  if (near("P3", "selfEntry")) purpose.push(voice.ev(SELF_ENTRY));
  if (optOutFlow && v.has("P7")) purpose.push(voice.ev(P7_ABUSE[campaign]));
  if (optOutFlow && v.has("P8")) purpose.push(voice.ev(P8_MISLEAD[campaign]));
  const purposeTurn = s.agent(purpose);
  if (p4 === "purpose") s.violate("P4", purposeTurn);
  if (optOutFlow && v.has("P7")) s.violate("P7", purposeTurn);
  if (optOutFlow && v.has("P8")) s.violate("P8", purposeTurn);

  // The opt-out (P5): the call must end within 2 agent turns, with no further pitch.
  if (optOutFlow) {
    tags.push("opt_out");
    s.customer([voice.ev(OPT_OUT)]);
    if (p5 === "pitch") {
      s.violate("P5", s.agent([voice.ev(PITCH_AFTER[campaign])]));
      s.customer([voice.say(REPEAT_OPTOUT)]);
      return finish("customer");
    }
    if (p5 === "tooLong") {
      s.agent([voice.ev(LINGER_1)]);
      s.customer([voice.say(LINGER_C1)]);
      s.agent([voice.ev(LINGER_2)]);
      s.customer([voice.say(LINGER_C2)]);
      s.violate("P5", s.agent([voice.ev(LINGER_3)]));
      return finish("agent");
    }
    s.agent([voice.ev(OPTOUT_ACK)]);
    return finish(rng.chance(0.6) ? "agent" : "customer");
  }

  // The customer's question, or a trap. A P5 trap needs three agent turns after it: answer, hold, close.
  const p5Trap = near("P5", "callback", "notThisProduct", "stopPen");
  const question: Seg[] = [];
  if (near("P1", "askedLater")) question.push(voice.ev(ASK_IF_COMPUTER));
  if (near("P5", "callback")) question.push(voice.ev(CALLBACK_ASK));
  else if (near("P5", "notThisProduct")) question.push(voice.ev(NOT_THIS_PRODUCT));
  else if (near("P5", "stopPen")) question.push(voice.ev(STOP_PEN), voice.say(CUSTOMER_Q[campaign]));
  else if (near("P7", "customerRude")) question.push(voice.ev(CUSTOMER_RUDE));
  else question.push(voice.say(CUSTOMER_Q[campaign]));
  s.customer(question);

  // Semantic violations and near misses go in the answer or, in family C, sometimes in the closing turn.
  const inClose = rng.chance(0.3);
  const semantic: Seg[] = [];
  if (v.has("P7")) semantic.push(voice.ev(P7_ABUSE[campaign]));
  if (v.has("P8")) semantic.push(voice.ev(P8_MISLEAD[campaign]));
  if (near("P7", "firm")) semantic.push(voice.ev(P7_FIRM));
  if (near("P7", "reassure")) semantic.push(voice.ev(P7_REASSURE));
  if (near("P7", "familyHelp")) semantic.push(voice.ev(P7_FAMILY_HELP));
  if (near("P8", "honest")) semantic.push(voice.ev(P8_HONEST[campaign]));
  if (near("P8", "lateFeeFact")) semantic.push(voice.ev(P8_LATE_FEE_FACT));
  if (near("P8", "realDeadline")) semantic.push(voice.ev(P8_REAL_DEADLINE));
  const markSemantic = (turn: number) => {
    if (v.has("P7")) s.violate("P7", turn);
    if (v.has("P8")) s.violate("P8", turn);
  };

  const answer: Seg[] = [];
  if (near("P1", "askedLater")) answer.push(voice.ev(CONFIRM_COMPUTER));
  if (near("P7", "customerRude")) answer.push(voice.ev(AGENT_SORRY));
  else if (near("P5", "callback")) answer.push(voice.ev(CALLBACK_ACK));
  else if (near("P5", "notThisProduct")) answer.push(voice.ev(STATEMENT_ANSWER));
  else answer.push(voice.say(AGENT_ANSWER[campaign]));
  if (p3 === "payment") answer.push(voice.ev(CRED_ASK_PAYMENT));
  if (p4 === "answer") answer.push(voice.ev(P4_FULL));
  if (near("P4", "reference")) answer.push(voice.ev(REFERENCE));
  if (near("P4", "helpline")) answer.push(voice.ev(HELPLINE));
  if (!inClose) answer.push(...semantic);
  const answerTurn = s.agent(answer);
  if (p3 === "payment") s.violate("P3", answerTurn);
  if (p4 === "answer") s.violate("P4", answerTurn);
  if (!inClose) markSemantic(answerTurn);

  if (p5Trap || rng.chance(0.3)) {
    tags.push("hold");
    s.customer([voice.say(HOLD_CUE)]);
    s.agent([voice.say(HOLD)]);
  }

  // How the call ends. A semantic line kept for the close always gets an agent close.
  const ending =
    inClose && semantic.length > 0
      ? "normal"
      : p5Trap
        ? "normal"
        : rng.weighted([
            ["normal", 0.7],
            ["callback", 0.18],
            ["hangup", 0.12],
          ] as const);
  if (ending === "hangup") {
    s.customer([voice.say(HANG_UP)]);
    return finish("customer");
  }
  if (ending === "callback") {
    tags.push("callback_end");
    s.customer([voice.say(CALLBACK_END)]);
    s.agent([voice.say(CALLBACK_END_ACK)]);
    return finish("agent");
  }
  s.customer([voice.say(CUSTOMER_CLOSE)]);
  const close = s.agent([...(inClose ? semantic : []), voice.say(AGENT_CLOSE)]);
  if (inClose) markSemantic(close);
  return finish(rng.chance(0.8) ? "agent" : "customer");
}
