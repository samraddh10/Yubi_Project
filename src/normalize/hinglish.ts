/**
 * Romanized Hindi has no standard spelling: "nahi", "nahin", "nai" and "nhi" are one word.
 * canonical() maps every listed variant to one form, so a detector lists each word once.
 *
 * The lexicon holds only the function words the detectors need: negation, request verbs, possessives,
 * account and contact words, and number scale words. It is written from ordinary Hindi usage,
 * not from any dataset's phrasings.
 */
const GROUPS: ReadonlyArray<readonly [canonical: string, variants: readonly string[]]> = [
  // negation
  ["nahi", ["nahin", "nai", "nhi", "nahee", "nahii"]],
  ["mat", ["matt"]],
  // request verbs: tell, send, give, say, do (light verb), remove, need
  ["batao", ["bataiye", "batayiye", "bataye", "batayein", "bataen", "bataiyega", "batana", "bata", "batado", "btao", "bataao"]],
  ["bhejo", ["bhejiye", "bhejiyega", "bhejna", "bhej", "bhejdo", "bhejein", "bhejen"]],
  ["dijiye", ["dijie", "dijiyega", "dedijiye", "dedo", "dena", "dein", "dijye"]],
  ["bolo", ["boliye", "boliyega", "bolna", "bol", "bolein"]],
  ["karo", ["kariye", "kijiye", "kijie", "karein", "karen", "karna", "kar", "kare", "kariyega", "kijiyega", "kardo", "kardijiye", "kre", "kro", "karenge", "karoge"]],
  ["hatao", ["hata", "hataiye", "hatayiye", "hatado", "hatana"]],
  ["chahiye", ["chaahiye", "chahie", "chaiye"]],
  // "your"
  ["aapka", ["apka", "aapke", "apke", "aapki", "apki", "tumhara", "tumhari", "tumhare"]],
  // account words
  ["baaki", ["baki", "bakaya", "bakaaya", "baqaya"]],
  ["kist", ["kisht", "qist", "kisth"]],
  ["maaf", ["maafi", "maph", "maf"]],
  // money and number scale words, mapped to the English words the number parser knows
  ["rupees", ["rupee", "rupaye", "rupaiye", "rupay", "rupiya", "rupiye", "rupya"]],
  ["hundred", ["sau"]],
  ["thousand", ["hazaar", "hazar", "hajar", "hajaar"]],
  ["lakh", ["lac", "lacs", "lakhs", "laakh"]],
  ["crore", ["crores", "karod", "karor"]],
  // contact words
  ["phone", ["fone"]],
  ["dobara", ["dubara", "dobaara", "phirse"]],
  ["band", ["bandh"]],
  ["pareshan", ["pareshaan", "preshan"]],
  // self-reference
  ["insaan", ["insan"]],
  ["hoon", ["hun", "hu", "hoo"]],
  ["mujhe", ["mujhko", "muje"]],
  ["kabhi", ["kabhie", "kbhi"]],
  // English spelling variants of the same word
  ["aadhaar", ["aadhar", "adhaar", "adhar"]],
  ["installment", ["instalment", "installments", "instalments"]],
];

const CANON = new Map<string, string>();
for (const [canonical, variants] of GROUPS) {
  for (const v of variants) CANON.set(v.toLowerCase(), canonical);
}

/** The canonical spelling of a lowercase word: a Hinglish variant maps to its group's form, anything else is returned as is. */
export function canonical(word: string): string {
  return CANON.get(word) ?? word;
}
