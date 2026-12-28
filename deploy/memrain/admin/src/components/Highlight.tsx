import { markedParts } from "../lib/marked-parts.ts";

// Wraps the query's words in <mark>. The snippet is split into strings and
// rendered as text children; nothing is parsed as HTML.
export function Highlight({ text, query }: { text: string; query: string }) {
  return <>{markedParts(text, query).map((p, i) => p.hit ? <mark key={i}>{p.text}</mark> : p.text)}</>;
}
