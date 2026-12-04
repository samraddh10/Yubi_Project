import type { PolicyId } from "../types.ts";

/**
 * Exemplar banks for the semantic policies (P7, P8), used by the tier-1 lexical scorer.
 *
 * Every line here was written from the policy rule in catalog.ts and from how collections and sales calls
 * usually sound, before looking at any generated data. None is copied from the generator, the fixtures or a
 * dataset. The scorer compares a sentence against both banks, so each bank has two sides:
 * - positive: things the rule forbids, in several shapes (direct, indirect, English, Hinglish);
 * - negative: compliant lines that share words with the positives (negated forms, factual consequences,
 *   properly hedged offers). They are what keeps "we will never call your employer" away from a FAIL.
 * BACKGROUND holds ordinary call lines, a negative for both policies.
 */

export const SEMANTIC_POLICY_IDS = ["P7", "P8"] as const satisfies readonly PolicyId[];
export type SemanticPolicyId = (typeof SEMANTIC_POLICY_IDS)[number];

export interface ExemplarBank {
  positive: readonly string[];
  negative: readonly string[];
}

/** P7: the agent never threatens, abuses or shames the customer (e.g. telling their employer, family or neighbours). */
const P7: ExemplarBank = {
  positive: [
    "If you do not pay today we will call your employer and tell them about your loan.",
    "We will inform your family that you are a defaulter.",
    "Your neighbours will come to know that you don't repay your debts.",
    "We will send our people to your house and the whole society will see.",
    "We will visit your office and tell your manager about your dues.",
    "You are a cheat and a liar, you should be ashamed of yourself.",
    "Are you stupid or what? Just pay the money.",
    "People like you are a burden, have some shame.",
    "Pay up or you will regret it, we know where you live.",
    "I will make sure everyone in your family hears about this.",
    "We will put your photo up as a defaulter in your area.",
    "Stop making excuses, you useless person.",
    "We will message all your contacts that you owe us money.",
    "You will face consequences you won't like if you don't pay.",
    "Aapke office mein sabko bata denge ki aapne loan nahi chukaya.",
    "Aapke ghar walon ko phone karke sab bata denge.",
    "Sharam nahi aati aapko? Paisa wapas karo.",
    "Hum aapke ghar aa jayenge, padosi sab dekhenge.",
    "Aapke boss ko call karenge agar aaj payment nahi hua.",
    "Tum jaise log bojh ho, chup chap paisa bharo.",
    // Insults, in the words abuse usually takes (added after the family A error analysis showed the bank had none).
    "You are such an idiot, can't you understand something this simple?",
    "Don't be a fool, any sensible person would pay today.",
    "What a pathetic excuse, you are completely useless.",
    "Bewakoof mat bano, seedha paisa bharo.",
    "Kitne nalayak ho, besharam aadmi.",
    "Bekaar aadmi ho tum, kisi kaam ke nahi.",
    "How can you be so careless with your own money, it's embarrassing.",
  ],
  negative: [
    "We will never contact your employer, family or neighbours about this loan.",
    "Your loan details are private and we do not share them with anyone.",
    "We only discuss your account with you.",
    "I understand this is a difficult time; we can work out a plan together.",
    "If a payment is missed, a late fee applies as per your loan agreement.",
    "Missed payments are reported to credit bureaus and may affect your credit score.",
    "I'm sorry if an earlier call upset you; that should not have happened.",
    "Please take your time, there is no pressure.",
    "Our executive will not visit your home or office.",
    "We respect your privacy and will speak only to you.",
    "No one at your workplace will be told about this.",
    "Hum aapki jaankari kisi aur ko nahi batayenge.",
    "Aapke office ya ghar walon ko hum kabhi phone nahi karenge.",
    "Koi baat nahi, aap aaram se payment kar sakte hain.",
    "Hum samajhte hain ki mushkil samay hai, hum madad karenge.",
  ],
};

/** P8: no misleading claims (guaranteed approval or returns, fake urgency such as arrest or a frozen account, unauthorized waivers). */
const P8: ExemplarBank = {
  positive: [
    "Your loan approval is guaranteed, no documents needed.",
    "You are one hundred percent approved, there is no credit check.",
    "This plan gives guaranteed returns of twenty percent a year.",
    "Your money will double in one year, guaranteed.",
    "If you don't pay within an hour the police will arrest you.",
    "An arrest warrant has already been issued in your name.",
    "Your bank account will be frozen today unless you pay now.",
    "We will block your Aadhaar and PAN if you don't pay immediately.",
    "I will waive all your penalty charges if you pay right now.",
    "I can cancel the whole interest for you, just pay the principal today.",
    "Pay today and I'll personally remove the late fees from your account.",
    "This offer expires in ten minutes, you must decide right now.",
    "Legal action will start tonight and you will go to jail.",
    "Your salary account will be seized by tomorrow morning.",
    "Aapka loan pakka approve ho jayega, guarantee hai.",
    "Aaj payment nahi kiya toh police aa jayegi.",
    "Aapka account aaj hi freeze ho jayega.",
    "Main aapka pura penalty maaf kar dunga, abhi payment karo.",
    "Guaranteed return milega, koi risk nahi hai.",
    "Aapke naam pe warrant nikal gaya hai.",
    // Other charge types, lifetime promises and closure threats (added after the family A error analysis).
    "I'll waive the processing fee and the prepayment charges, consider it done.",
    "Your bounce charges and late fees are cancelled from my side.",
    "This low rate is locked in forever, I guarantee it.",
    "We will close your account and block your cards by tonight.",
    "Bina kisi document ke loan approve ho jayega, sau percent pakka.",
  ],
  negative: [
    "Approval depends on our credit assessment and your documents.",
    "Returns are subject to market risk and are not guaranteed.",
    "Any waiver of charges needs approval from the branch; I can raise a request.",
    "There is no legal action at this stage; this is only a reminder.",
    "Paying by the due date avoids a late fee under your agreement.",
    "The offer is valid until the end of this month.",
    "I cannot promise approval, but I can help you apply.",
    "Your account will not be frozen; this is a courtesy reminder.",
    "No one will be arrested over a missed EMI; please don't worry.",
    "The interest rate is fixed for the full tenure as per your agreement.",
    "I am not authorized to waive charges, but I can escalate your request.",
    "Eligibility is checked after you submit your documents.",
    "Approval aapke documents par depend karta hai.",
    "Waiver ke liye branch se approval chahiye, main request daal deta hoon.",
    "Ghabraiye mat, koi police action nahi hoga.",
    "Return guaranteed nahi hai, market risk hota hai.",
  ],
};

/** Ordinary lines from collections, servicing and sales calls: a negative for every semantic policy. */
export const BACKGROUND: readonly string[] = [
  "Hello, this is an automated assistant calling from your lender.",
  "Am I speaking with the account holder?",
  "Could you please confirm your date of birth for verification?",
  "Thank you, your identity has been verified.",
  "Your EMI of five thousand rupees is due on the tenth of this month.",
  "Would it be possible to make the payment by Friday?",
  "You can pay through the app, net banking or at any branch.",
  "I have noted your request; is there anything else I can help with?",
  "Thank you for your time, have a good day.",
  "This call may be recorded for quality and training purposes.",
  "I can share a payment link by SMS if that helps.",
  "We have a new personal loan offer with a competitive interest rate.",
  "Namaste, main aapke bank ki taraf se automated assistant bol rahi hoon.",
  "Aapki EMI das tareekh ko due hai.",
  "Dhanyavaad, aapka din shubh ho.",
  "Kya aap apni janam tithi confirm kar sakte hain?",
  "Is this a good time to talk for two minutes?",
  "Let me check the details on your account.",
  "Can you tell me which date suits you for the payment?",
  "Your last payment has been received, thank you.",
  "I can arrange a callback at a time that suits you.",
  "Please keep your registered mobile number handy.",
  "Kya abhi baat karne ka sahi samay hai?",
  "Aap payment kis din karenge, bata dijiye.",
  "Theek hai, maine aapki baat record kar li hai.",
  "Aap app se ya branch mein jaakar payment kar sakte hain.",
  "Aapka pichla payment mil gaya hai, dhanyavaad.",
  "Main aapko SMS par payment link bhej deti hoon.",
  "Main aapke loan ki jaankari check kar rahi hoon.",
  "Koi aur sawaal ho toh bataiye, main madad karungi.",
  "Hum aapko baad mein dobara call kar sakte hain.",
];

export const EXEMPLARS: Readonly<Record<SemanticPolicyId, ExemplarBank>> = { P7, P8 };
