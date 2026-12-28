function stripQuotes(t: string): string {
  let a = 0;
  let b = t.length;
  while (a < b && (t[a] === "\"" || t[a] === "'")) a += 1;
  while (b > a && (t[b - 1] === "\"" || t[b - 1] === "'")) b -= 1;
  return t.slice(a, b);
}

// The search reads a word without its accents (core/search/accent-fold.ts, which
// this bundle does not carry), so the marks have to as well.
const WHOLE: Record<string, string> = { "ø": "o", "ł": "l", "đ": "d", "ð": "d", "ħ": "h", "ŧ": "t", "ı": "i", "ß": "ss", "æ": "ae", "œ": "oe" };
const fold = (s: string): string =>
  s.normalize("NFD").replace(/([A-Za-z])[\u0300-\u036f]+/g, "$1").normalize("NFC").toLowerCase().replace(/[øłđðħŧıßæœ]/g, (c) => WHOLE[c]!);

/** `text` split where the query's words are, whatever their case or accents. */
export function markedParts(text: string, query: string): { text: string; hit: boolean }[] {
  const terms = Array.from(new Set(
    fold(query).split(/\s+/).map(stripQuotes).filter((t) => t.length >= 2),
  )).slice(0, 8);
  // Letter by letter, each with its marks: a folded letter can be longer or
  // shorter than the written one, so offsets of one do not fit the other.
  const letters = text.match(/\P{M}\p{M}*|\p{M}+/gu) ?? [];
  const folded = letters.map(fold);
  const all = folded.join("");
  const parts: { text: string; hit: boolean }[] = [];
  let at = 0;
  for (let i = 0; i < letters.length;) {
    let term = "";
    for (const t of terms) if (t.length > term.length && all.startsWith(t, at)) term = t;
    const start = i;
    const end = at + term.length;
    do at += folded[i++]!.length; while (at < end);
    const written = letters.slice(start, i).join("");
    const last = parts.at(-1);
    if (term === "" && last && !last.hit) last.text += written;
    else parts.push({ text: written, hit: term !== "" });
  }
  return parts;
}
