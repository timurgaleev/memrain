import { useId, useState } from "react";
import { tool } from "../api.ts";
import { useAsync, useDebounced } from "../hooks.ts";
import { parseResolveSlugs } from "../lib/tool-result.ts";
import { buildHash } from "../lib/route.ts";
import { Section } from "../components/Tile.tsx";

/** Find a page by its name or address and open it in one of the library's views; nobody has to type an exact address. */
export function PageFinder({ view, label }: { view: "entity" | "graph"; label: string }) {
  const id = useId();
  const [draft, setDraft] = useState("");
  const q = useDebounced(draft.trim(), 250);
  const hits = useAsync(async (s) => (q === "" ? [] : parseResolveSlugs(await tool("resolve_slugs", { query: q, limit: 10 }, s))), [q]);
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
        <Section state={hits} isEmpty={(d) => d.length === 0} emptyText="No page matches that name.">
          {(d) => (
            <ul className="line-list">
              {d.map((h) => (
                <li key={h.slug}>
                  <span>
                    <a className="cell-link" href={open(h.slug)}>{h.title || h.slug}</a>
                    {h.title && <span className="cell-sub mono">{h.slug}</span>}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </Section>
      )}
    </section>
  );
}
