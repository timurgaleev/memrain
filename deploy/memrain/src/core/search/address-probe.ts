/**
 * The mail addresses a person named in a query is likely to write from.
 *
 * The 'simple' parser keeps `first.last@host` as one lexeme, so a page that
 * holds only a person's address never matches their name. A query names people
 * by words, so each pair of neighbouring words gives the local parts such an
 * address usually has: both orders, joined by a dot, underscore, hyphen or
 * nothing.
 */

/** Each pair costs one index probe per local part, about 0.7 ms each. */
const MAX_PAIRS = 8;
const MAX_WORDS = 64;
const MAX_WORD_LENGTH = 40;
const JOINERS = [".", "_", "-", ""] as const;

/** `Müller` as an address spells it: `mueller`, and `muller`. Empty for a word an address cannot spell. */
function asciiForms(word: string): string[] {
  const lower = word.toLowerCase().replace(/['’]/g, "");
  const strip = (s: string) => s.replace(/ß/g, "ss").normalize("NFD").replace(/\p{M}/gu, "");
  const german = lower.normalize("NFC").replace(/ä/g, "ae").replace(/ö/g, "oe").replace(/ü/g, "ue");
  return [strip(german), strip(lower)].filter((s) => /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(s));
}

/**
 * Local parts (`first.last`, `last.first`, …) for the names in `query`, most
 * likely names first. Every value is [a-z0-9._-] only. Words that are part of
 * an address already are left to the identifier probe, and `stopwords` name
 * nobody.
 */
export function addressLocalParts(query: string, stopwords: ReadonlySet<string>): string[] {
  const words = query.split(/\s+/).filter((w) => !w.includes("@")).slice(0, MAX_WORDS)
    .flatMap((w) => w.match(/[\p{L}\p{M}\p{N}]+(?:['’-][\p{L}\p{M}\p{N}]+)*/gu) ?? [])
    .filter((w) => w.length > 1 && w.length <= MAX_WORD_LENGTH && !stopwords.has(w.toLowerCase()))
    .slice(0, MAX_WORDS);
  // Neighbours first, then the words either side of one middle name.
  const pairs = [1, 2].flatMap((gap) => words.slice(gap).map((b, i): [string, string] => [words[i]!, b]));
  const named = (p: [string, string]) => p.every((w) => /^\p{Lu}/u.test(w));
  const picked = [...pairs.filter(named), ...pairs.filter((p) => !named(p))].slice(0, MAX_PAIRS);
  const out = new Set<string>();
  for (const [a, b] of picked) {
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
