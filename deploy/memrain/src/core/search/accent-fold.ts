/**
 * Accents off Latin letters, so "Jose" and "José" are one word to a lookup:
 * é → e, ü → u, ø → o, ł → l, ß → ss, æ → ae. Case and every other script stay
 * as they are; the Cyrillic й is a letter of its own, not an и with a mark.
 *
 * The keyword index is built from text folded by memrain_fold_accents
 * (migration 265), so a word is folded the same way before it is looked up, by
 * that function in SQL and by {@link foldAccents} in code. The two agree on every
 * letter (tests/accent_fold.test.ts). A chunk stored before 265 keeps its
 * accents in the index until cycle/accent-refold.ts rewrote it: the keyword
 * search therefore asks memrain_keyword_query, which takes both forms.
 */

const FOLDABLE = /[\u00C0-\u036F\u1E00-\u1EFF]/;

const WHOLE: Readonly<Record<string, string>> = {
  "ø": "o", "Ø": "O", "ł": "l", "Ł": "L", "đ": "d", "Đ": "D", "ð": "d", "Ð": "D", "ħ": "h", "Ħ": "H", "ŧ": "t", "Ŧ": "T", "ı": "i",
  "ß": "ss", "ẞ": "SS", "æ": "ae", "Æ": "AE", "œ": "oe", "Œ": "OE",
};

export function foldAccents(text: string): string {
  if (!FOLDABLE.test(text)) return text;
  return text.normalize("NFD").replace(/([A-Za-z])[\u0300-\u036F]+/g, "$1").normalize("NFC")
    .replace(/[øłđðħŧıßẞæœ]/gi, (c) => WHOLE[c]!);
}
