import { useRef, useState } from "react";
import { tool } from "../api.ts";
import { useDebounced, useNow, usePagedList } from "../hooks.ts";
import { Section } from "../components/Tile.tsx";
import { fmtAgo, fmtInt } from "../lib/format.ts";
import { groupTitle, pageName, typeChoice, typeFilter, typeNames, typeOf, type Numbers } from "../lib/page-types.ts";
import { parsePageList } from "../lib/tool-result.ts";
import { buildHash } from "../lib/route.ts";
import { PageIntro } from "../components/PageIntro.tsx";
import { LoadMore } from "../components/LoadMore.tsx";

const SORTS = [
  { v: "updated_desc", label: "Recently updated" },
  { v: "updated_asc", label: "Least recently updated" },
  { v: "created_desc", label: "Recently created" },
  { v: "slug", label: "Address A–Z" },
] as const;

const SINCE = [
  { v: "", label: "Any time" },
  { v: "1", label: "Last 24h" },
  { v: "7", label: "Last 7 days" },
  { v: "30", label: "Last 30 days" },
] as const;

/** `numbers`: how many pages of each type the person reads, to choose the type from; null while they are read. `only`: the type or group to start with. */
export function PagesPage({ numbers, only }: { numbers?: Numbers | null; only?: string | null }) {
  const now = useNow(30_000);
  const [type, setType] = useState(only ?? "");
  const [tag, setTag] = useState("");
  const [sort, setSort] = useState<(typeof SORTS)[number]["v"]>("updated_desc");
  const [since, setSince] = useState<(typeof SINCE)[number]["v"]>("");
  const dType = useDebounced(type.trim(), 300);
  const dTag = useDebounced(tag.trim(), 300);

  const group = groupTitle(type);
  // One cutoff for a list and every page after its first: the server's cursor belongs to the exact filters it was given for.
  const cutoff = useRef("");

  const list = usePagedList(async (cursor, limit, signal) => {
    const args: Record<string, unknown> = { sort, limit, ...typeFilter(dType) };
    if (cursor) args.cursor = cursor;
    if (dTag) args.tag = dTag;
    if (cursor === null) cutoff.current = new Date(Date.now() - Number(since) * 86_400_000).toISOString();
    if (since) args.since = cutoff.current;
    const d = await tool("page_list", args, signal ?? undefined);
    const next = (d as { next_cursor?: unknown } | null)?.next_cursor;
    return { items: parsePageList(d), next: typeof next === "string" ? next : null };
  }, [dType, dTag, sort, since]);

  return (
    <>
      <h1 className="page-title">Pages</h1>
      <PageIntro>
        Everything Memrain has written down, one note or document per page. To open a page by its name,
        press <kbd>⌘K</kbd> or <kbd>Ctrl+K</kbd>.
      </PageIntro>
      <div className="filter-bar filter-wrap">
        <label className="field">
          <span>Type</span>
          {numbers === null ? <select disabled aria-busy="true"><option>Counting…</option></select> : numbers || group !== null ? (
            <select value={type} onChange={(e) => setType(e.target.value)}>
              <option value="">All{numbers && ` (${fmtInt(numbers.total)})`}</option>
              {group !== null ? <option value={type}>{group}</option>
                : type !== "" && !numbers?.types.some((t) => t.type === typeOf(type)) && <option value={type}>{typeNames(typeOf(type))} (0)</option>}
              {numbers?.types.flatMap((t) => (t.type ? [<option key={t.type} value={typeChoice(t.type)}>{typeNames(t.type)} ({fmtInt(t.pages)})</option>] : []))}
            </select>
          ) : <input value={typeOf(type)} onChange={(e) => setType(typeChoice(e.target.value))} placeholder="any" maxLength={64} />}
        </label>
        <label className="field">
          <span>Tag</span>
          <input value={tag} onChange={(e) => setTag(e.target.value)} placeholder="any" maxLength={100} />
        </label>
        <label className="field">
          <span>Updated</span>
          <select value={since} onChange={(e) => setSince(e.target.value as typeof since)}>
            {SINCE.map((s) => <option key={s.v} value={s.v}>{s.label}</option>)}
          </select>
        </label>
        <label className="field">
          <span>Sort</span>
          <select value={sort} onChange={(e) => setSort(e.target.value as typeof sort)}>
            {SORTS.map((s) => <option key={s.v} value={s.v}>{s.label}</option>)}
          </select>
        </label>
      </div>

      <Section state={list} isEmpty={(d) => d.items.length === 0} emptyText="No pages match these filters.">
        {({ items: rows }) => (
          <>
            <div className="table-wrap">
              <table className="stack-table">
                <thead><tr><th>Page</th><th>Type</th><th>Updated</th></tr></thead>
                <tbody>
                  {rows.map((r) => (
                    <tr key={r.slug}>
                      <th scope="row">
                        <a href={buildHash({ name: "page", param: r.slug })} className="cell-link">
                          <span>{r.title || r.slug}</span>
                          {r.title && <span className="mono muted cell-sub">{r.slug}</span>}
                        </a>
                      </th>
                      <td data-label="Type"><span title={r.type ?? undefined}>{pageName(r)}</span></td>
                      <td data-label="Updated" className="muted" title={r.updated_at ?? undefined}>{fmtAgo(r.updated_at, now)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <LoadMore list={list} />
          </>
        )}
      </Section>
    </>
  );
}
