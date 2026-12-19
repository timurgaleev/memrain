/**
 * Rank priors: small, query-gated multipliers on a candidate's fused score,
 * applied with the other boosts before the re-sort. Each prior needs a
 * competitor of the preferred kind in the same candidate set, so a set with
 * nothing to prefer is unchanged.
 *
 *   - organization over person: a query that describes a company or product,
 *     names no person in the set and does not ask for one moves person pages
 *     (x0.85) below company pages that score close to them; a request for a
 *     quote or statement prefers the document that holds it over the
 *     speaker's profile the same way.
 *   - temporal: a "when did ..." question prefers rows with a document or
 *     event date (frontmatter date, published, event date, filename) over
 *     undated ones (x0.85).
 */
import { inferPageType } from "../pages.ts";

export const PERSON_PRIOR = 0.85;
export const UNDATED_PRIOR = 0.85;

const PERSON_TYPES = new Set(["person", "people"]);
const ORG_TYPES = new Set(["company", "companies", "organization", "organisation", "org", "orgs", "startup", "product"]);
const DOCUMENT_TYPES = new Set([
  "media", "meeting", "meetings", "conversation", "conversations", "transcript", "transcripts", "source", "sources",
  "writing", "note", "notes", "email", "emails", "slack", "podcast", "video", "talk",
]);
const ASKS_FOR_PERSON = /\b(?:who|whom|whose|person|people|founder|founders|co-?founder|ceo|cto|cfo|coo|partner|investor|engineer|bio|biography|background|contact|email|phone)\b/i;
const ASKS_FOR_ORG = /\b(?:company|companies|startup|startups|business|businesses|firm|product|products|platform|api|apis|app|apps|tool|tools|service|services|software|saas|marketplace|provider|vendor|brand|maker|manufacturer|organization|organisation|org|nonprofit|lab|agency|studio|builds|makes|sells|offers)\b/i;
const ASKS_FOR_QUOTE = /\b(?:quote|quoted|quotes|said|says|saying|statement|remark|remarks|told)\b/i;
const TEMPORAL = /^\s*when\b|\bwhat (?:date|day|month|year)\b|\bsince when\b|\bhow long ago\b/i;
const DATED_SOURCES = new Set(["date", "published", "filename", "event_date"]);
const STOP = new Set(["the", "a", "an", "of", "and", "or", "for", "to", "in", "on", "at", "by", "with", "from", "is", "are", "was", "were", "did", "does", "do", "what", "when", "where", "which", "how", "who", "about", "that", "this"]);

const words = (text: string): string[] => text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];

type Row = {
  payload?: {
    sourcePath?: string;
    title?: string | null;
    frontmatter?: unknown;
    effective_date?: string | null;
    effective_date_source?: string | null;
  };
};

/**
 * The page's kind: its frontmatter `type`, else the first folder of its path
 * that names a page type (`people/` is a person, `companies/` a company), so
 * `memory/people/jane.md` and a source-scoped mirror `page://src/people/jane`
 * read as person pages. Empty when neither says.
 */
function typeOf(r: Row): string {
  const fm = r.payload?.frontmatter;
  if (fm && typeof fm === "object" && !Array.isArray(fm)) {
    const t = (fm as Record<string, unknown>)["type"];
    if (typeof t === "string" && t.trim().length > 0) return t.trim().toLowerCase();
  }
  const folders = (r.payload?.sourcePath ?? "").replace(/^page(?:-truth)?:\/\//, "").split("/").slice(0, -1);
  for (const folder of folders) {
    const kind = inferPageType(folder);
    if (kind) return kind;
  }
  return "";
}
const isDated = (r: Row): boolean => !!r.payload?.effective_date && DATED_SOURCES.has(r.payload.effective_date_source ?? "");

/** True when a query word is a name word of some person page in the set. */
function namesListedPerson(queryWords: ReadonlySet<string>, rows: readonly Row[]): boolean {
  for (const r of rows) {
    if (!PERSON_TYPES.has(typeOf(r))) continue;
    const leaf = (r.payload?.sourcePath ?? "").replace(/\.md$/i, "").split("/").pop() ?? "";
    const name = [...words(r.payload?.title ?? ""), ...words(leaf)];
    if (name.some((w) => w.length >= 3 && !STOP.has(w) && queryWords.has(w))) return true;
  }
  return false;
}

/** The prior for each row (1 = none), judged against the whole candidate set. */
export function rankPriorFactors(rows: readonly Row[], query: string): number[] {
  const types = new Set(rows.map(typeOf));
  const has = (set: ReadonlySet<string>) => [...types].some((t) => set.has(t));
  const personDemoted = has(PERSON_TYPES) && !namesListedPerson(new Set(words(query)), rows) && (
    (has(ORG_TYPES) && ASKS_FOR_ORG.test(query) && !ASKS_FOR_PERSON.test(query)) || (ASKS_FOR_QUOTE.test(query) && has(DOCUMENT_TYPES)));
  const temporal = TEMPORAL.test(query) && rows.some(isDated) && rows.some((r) => !isDated(r));
  return rows.map((r) => {
    let prior = 1;
    if (personDemoted && PERSON_TYPES.has(typeOf(r))) prior *= PERSON_PRIOR;
    if (temporal && !isDated(r)) prior *= UNDATED_PRIOR;
    return prior;
  });
}
