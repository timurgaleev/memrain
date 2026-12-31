import { useId, useState, type KeyboardEvent, type ReactNode } from "react";

const PAGE = 50;
const SEARCH_FROM = 10;

/** Enter in a search never sends the form around it: what the search hides may be ticked. */
export const enterSearches = (e: KeyboardEvent): void => { if (e.key === "Enter") e.preventDefault(); };

/**
 * Search and paging for a list the server sends whole. The search box appears
 * once the list is long enough to need one, and stays while something is typed
 * in it; `more` brings the next page.
 */
export function useListFilter<T>(items: readonly T[], label: string, text: (item: T) => string): { shown: T[]; search: ReactNode; more: ReactNode } {
  const field = useId();
  const [query, setQuery] = useState("");
  const [limit, setLimit] = useState(PAGE);
  const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const found = items.filter((i) => { const t = text(i).toLowerCase(); return words.every((w) => t.includes(w)); });
  const left = found.length - limit;
  return {
    shown: found.slice(0, limit),
    search: (items.length > SEARCH_FROM || query !== "") && (
      <div className="field list-search">
        <label htmlFor={field}>{label}</label>
        <input id={field} type="search" value={query} autoComplete="off" spellCheck={false} onKeyDown={enterSearches} onChange={(e) => { setQuery(e.target.value); setLimit(PAGE); }} />
      </div>
    ),
    more: found.length === 0 && words.length > 0
      ? <p className="empty-note" role="status">Nothing matches “{query.trim()}”.</p>
      : left > 0 && <button type="button" className="btn btn-secondary btn-sm mt-2" onClick={() => setLimit(limit + PAGE)}>Show more ({left} left)</button>,
  };
}
