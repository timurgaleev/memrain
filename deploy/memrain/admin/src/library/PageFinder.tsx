import { useId, useState } from "react";
import { api, tool } from "../api.ts";
import { useAsync, useDebounced } from "../hooks.ts";
import { parseResolveSlugs } from "../lib/tool-result.ts";
import { buildHash } from "../lib/route.ts";
import { Section } from "../components/Tile.tsx";
import { slugTitle } from "../components/ReviewCards.tsx";
import { fmtInt } from "../lib/format.ts";

interface Found { slug: string; title: string | null; facts: number }

/** Find a page by its name or address and open it in one of the library's views; nobody has to type an exact address. */
export function PageFinder({ view, label }: { view: "entity" | "graph"; label: string }) {
  const id = useId();
  const [draft, setDraft] = useState("");
  const q = useDebounced(draft.trim(), 250);
  const hits = useAsync<Found[]>(async (s) => {
    if (q === "") return [];
    const [pages, subjects] = await Promise.all([
      tool("resolve_slugs", { query: q, limit: 10 }, s).then(parseResolveSlugs),
      view === "entity" ? api.factSubjects(q, s) : [],
    ]);
    const facts = new Map(subjects.map((h) => [h.slug, h.facts]));
    const named = new Set(pages.map((h) => h.slug));
    // Facts can be about somebody who has no page yet; what has facts comes before a page that has none.
    return [...pages.map((h) => ({ slug: h.slug, title: h.title || null, facts: facts.get(h.slug) ?? 0 })),
      ...subjects.filter((h) => !named.has(h.slug)).map((h) => ({ slug: h.slug, title: slugTitle(h.slug), facts: h.facts }))]
      .sort((a, b) => Number(b.facts > 0) - Number(a.facts > 0));
  }, [q, view]);
  const open = (slug: string) => buildHash({ name: view, param: slug });
  return (
    <section className="panel page-finder">
      <form onSubmit={(e) => { e.preventDefault(); const first = hits.data?.[0]; if (first && q === draft.trim()) window.location.hash = open(first.slug); }}>
        <div className="field list-search">
          <label htmlFor={id}>{label}</label>
          <input id={id} type="search" value={draft} autoComplete="off" spellCheck={false} maxLength={512} onChange={(e) => setDraft(e.target.value)} />
        </div>
      </form>
      {q !== "" && (
        <Section state={hits} isEmpty={(d) => d.length === 0} emptyText={view === "entity" ? "Nothing here has that name." : "No page matches that name."}>
          {(d) => (
            <ul className="line-list">
              {d.map((h) => (
                <li key={h.slug}>
                  <span>
                    <a className="cell-link" href={open(h.slug)}>{h.title || h.slug}</a>
                    {h.title && <span className="cell-sub mono">{h.slug}</span>}
                  </span>
                  {view === "entity" && <span className="muted small">{h.facts === 0 ? "No facts yet" : h.facts === 1 ? "1 fact" : `${fmtInt(h.facts)} facts`}</span>}
                </li>
              ))}
            </ul>
          )}
        </Section>
      )}
    </section>
  );
}
