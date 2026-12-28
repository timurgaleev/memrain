/**
 * The mail addresses a person named in a query is likely to write from.
 *
 * The 'simple' parser keeps `first.last@host` as one lexeme, so a page that
 * holds only a person's address never matches their name. A query names people
 * by words, so each pair of neighbouring words gives the local parts such an
 * address usually has: both orders, joined by a dot, underscore, hyphen or
 * nothing.
 *
 * An address that does not spell the name ("dq7@"), or belongs to a name in a
 * script no address is written in, is read off the pages that show the two
 * side by side (keyword.ts storedAddresses).
 */

/** Each pair costs one index probe per local part, about 0.7 ms each. */
const MAX_PAIRS = 8;
const MAX_WORDS = 64;
const MAX_WORD_LENGTH = 40;
const JOINERS = [".", "_", "-", ""] as const;

/** Latin letters that are no letter plus a mark, so stripping marks leaves them. */
const FOLD: Readonly<Record<string, string>> = { đ: "d", ð: "d", ø: "o", ł: "l", ħ: "h", ŧ: "t", ı: "i", æ: "ae", œ: "oe", þ: "th" };

/** `Müller` as an address spells it: `mueller`, and `muller`. Empty for a word an address cannot spell. */
function asciiForms(word: string): string[] {
  const lower = word.toLowerCase().replace(/['’]/g, "");
  const strip = (s: string) => s.replace(/ß/g, "ss").replace(/[đðøłħŧıæœþ]/g, (c) => FOLD[c]!).normalize("NFD").replace(/\p{M}/gu, "");
  const german = lower.normalize("NFC").replace(/ä/g, "ae").replace(/ö/g, "oe").replace(/ü/g, "ue");
  return [strip(german), strip(lower)].filter((s) => /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(s));
}

const WORD_RE = /[\p{L}\p{M}\p{N}]+(?:['’-][\p{L}\p{M}\p{N}]+)*/gu;

/** The words of a query that may name someone: none of an address it types, which the identifier probe finds. */
function nameWords(query: string, stopwords: ReadonlySet<string>): string[] {
  return query.split(/\s+/).filter((w) => !w.includes("@")).slice(0, MAX_WORDS)
    .flatMap((w) => w.match(WORD_RE) ?? [])
    .filter((w) => w.length > 1 && w.length <= MAX_WORD_LENGTH && !stopwords.has(w.toLowerCase()))
    .slice(0, MAX_WORDS);
}

const named = (p: readonly [string, string]): boolean => p.every((w) => /^\p{Lu}/u.test(w));

/** Neighbours first, then the words either side of one middle name; capitalised pairs before the rest. */
function namePairs(words: readonly string[]): Array<[string, string]> {
  const pairs = [1, 2].flatMap((gap) => words.slice(gap).map((b, i): [string, string] => [words[i]!, b]));
  return [...pairs.filter(named), ...pairs.filter((p) => !named(p))].slice(0, MAX_PAIRS);
}

/**
 * Local parts (`first.last`, `last.first`, …) for the names in `query`, most
 * likely names first. Every value is [a-z0-9._-] only. Words that are part of
 * an address already are left to the identifier probe, and `stopwords` name
 * nobody.
 */
export function addressLocalParts(query: string, stopwords: ReadonlySet<string>): string[] {
  const out = new Set<string>();
  for (const [a, b] of namePairs(nameWords(query, stopwords))) {
    const [as, bs] = [asciiForms(a), asciiForms(b)];
    if (as.length < 2 || bs.length < 2) continue;
    for (const i of [0, 1]) {
      for (const j of JOINERS) {
        out.add(`${as[i]}${j}${bs[i]}`);
        out.add(`${bs[i]}${j}${as[i]}`);
      }
    }
  }
  return [...out];
}

/** Scripts written without spaces inside a name, so one word is a whole one. */
const WHOLE_NAME_RE = /^[\p{Script=Han}\p{Script=Hangul}\p{Script=Hiragana}\p{Script=Katakana}]{2,}$/u;
/** Of a query typed without capitals, only one this short is taken for a name: every pair of a longer one would be looked up. */
const MAX_PLAIN_WORDS = 3;
const MAX_ADDRESSES = 8;

/** The names a query types, as phrases to look for on a page: a pair in both orders, or one word in a script that writes a name as one. */
export function typedNames(query: string, stopwords: ReadonlySet<string>): string[] {
  const words = nameWords(query, stopwords);
  const pairs = namePairs(words);
  const names = pairs.some(named) ? pairs.filter(named)
    : words.length <= MAX_PLAIN_WORDS || !words.some((w) => /^[\p{Lu}\p{Ll}]/u.test(w)) ? pairs : [];
  return [...new Set([...names.flatMap(([a, b]) => [`${a} ${b}`, `${b} ${a}`]), ...words.filter((w) => WHOLE_NAME_RE.test(w)).slice(0, MAX_PAIRS)])];
}

/**
 * The addresses `pages` show beside a name the query types: `Name <address>` in
 * a mail or meeting header, and a contact page's own. Every word of the shown
 * name must be typed ("Dana" alone names many), so another person's address on
 * the same page is left out. Every value is [a-z0-9._@-] only.
 */
export function addressesBesideNames(query: string, stopwords: ReadonlySet<string>, pages: readonly string[]): string[] {
  const key = (w: string): string => w.normalize("NFC").toLowerCase();
  const typed = new Set(nameWords(query, stopwords).map(key));
  const isTyped = (shown: string): boolean => {
    const words = shown.length > 200 ? [] : shown.match(WORD_RE) ?? [];
    return (words.length >= 2 || (words.length === 1 && WHOLE_NAME_RE.test(words[0]!))) && words.every((w) => typed.has(key(w)));
  };
  const out = new Set<string>();
  for (const page of pages) {
    let title = "";
    for (const line of page.split("\n")) {
      if (line.startsWith("# ")) title = line.slice(2);
      const email = /^- Email: ([\w.-]+@[a-z0-9.-]+)$/i.exec(line.trimEnd())?.[1];
      if (email !== undefined && isTyped(title)) out.add(email.toLowerCase());
      let from = line.slice(0, 40).search(/:\s/) + 1;
      for (const m of line.matchAll(/<([\w.-]{1,64}@[a-z0-9.-]{1,253})>/gi)) {
        if (isTyped(line.slice(from, m.index))) out.add(m[1]!.toLowerCase());
        from = m.index + m[0].length;
      }
    }
  }
  return [...out].slice(0, MAX_ADDRESSES);
}
