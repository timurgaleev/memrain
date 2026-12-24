/**
 * Superseded pages: a page that another page explicitly replaces stays findable,
 * but it no longer stands above its replacement and it says who replaced it.
 *
 * Read from one thing only: a `supersedes` link somebody wrote with the `link`
 * tool (`link_source = 'manual'`), valid today, from a live page to a live page
 * of the same source. A bare `supersedes:` line in frontmatter creates no link
 * and changes nothing here.
 *
 * Runs last, over the rows the caller gets: after the token budget and the
 * adaptive cap, and after whatever a caller that cuts, filters or fuses the
 * result itself does to it (`SearchOptions.deferSuperseded`). When the old page
 * and a newer page of its chain are both among them, the newer one goes first:
 * the rows of these pages share out the places they already hold, every other
 * row stays where it is, and no page is added or dropped. A replacement that is not among them is
 * only named: `superseded_by` on the old page's first row. A chain (A <- B <- C)
 * names its last page; pages that replace each other in a circle are left alone.
 *
 * Some pages keep their place whatever replaces them: a page the query names
 * (title, slug or alias) and the pages the relationship arm found.
 *
 * A link counts only when the caller may see both of its pages, so a hidden page
 * leaves no trace in the order or in a name. A search bounded in time does not
 * come here: the page in force then may be the old one. The query cache stores
 * the ranking without this stage and applies it on every read, so an order never
 * outlives its link. Fail-open: a failed read leaves the results as they are.
 */
import type { Engine } from "../engine/interface.ts";
import { linkValiditySql } from "../link-validity.ts";
import { linkDiarySql } from "../links-privacy.ts";
import { andSourceScope } from "../source-scope.ts";
import { groupByPage, type CollapsibleHit } from "./collapse.ts";
import type { SearchExplain } from "./explain.ts";

/** Links followed from one superseded page to the page in force. */
const MAX_CHAIN = 8;

export interface SupersededOptions {
  engine: Engine;
  sourceIds?: readonly string[];
  remote?: boolean;
  /** True when the caller may be shown this page. */
  visible: (slug: string, sourceId: string) => Promise<boolean>;
  /** Keys of the result pages the query names; asked only when a page would move. */
  named: () => Promise<ReadonlySet<string>>;
  /** Keys of the pages the relationship arm found. */
  pinned: ReadonlySet<string>;
}

export type SupersedableHit = CollapsibleHit & { title?: string | null; superseded_by?: string; explain?: SearchExplain };

/** This stage bound to one search: takes the rows the caller returns, last of all. */
export type SupersededPass = <T extends SupersedableHit>(rows: readonly T[]) => Promise<T[]>;

interface PageRef { key: string; slug: string; sourceId: string }
const refOf = (slug: string, sourceId: string): PageRef => ({ key: `${sourceId}:${slug}`, slug, sourceId });

/** The next page in force for each superseded page, followed link by link until nothing newer is left. */
async function replacements(pages: PageRef[], opts: SupersededOptions): Promise<Map<string, PageRef>> {
  const next = new Map<string, PageRef>();
  const asked = new Set<string>();
  const seen = new Map<string, boolean>();
  const visible = async (p: PageRef): Promise<boolean> => {
    if (!seen.has(p.key)) seen.set(p.key, await opts.visible(p.slug, p.sourceId));
    return seen.get(p.key)!;
  };
  let frontier = pages;
  for (let hop = 0; hop < MAX_CHAIN && frontier.length > 0; hop++) {
    const wanted = new Set(frontier.map((p) => p.key));
    for (const key of wanted) asked.add(key);
    const params: unknown[] = [[...new Set(frontier.map((p) => p.slug))]];
    const { rows } = await opts.engine.query<{ old: string; replacement: string; source_id: string }>(
      `SELECT l.target_slug AS old, l.source_slug AS replacement, l.source_id
         FROM links l
         JOIN pages o ON o.slug = l.target_slug AND o.source_id = l.source_id AND o.deleted_at IS NULL
         JOIN pages n ON n.slug = l.source_slug AND n.source_id = l.source_id AND n.deleted_at IS NULL
        WHERE l.target_slug = ANY($1::text[]) AND l.type = 'supersedes' AND l.link_source = 'manual'
          AND l.source_slug <> l.target_slug${andSourceScope("l.source_id", opts.sourceIds, params)}${linkValiditySql("l", { status: "active" }, params)}${linkDiarySql("l", opts.remote, params)}
        ORDER BY l.valid_from DESC NULLS LAST, l.id DESC`,
      params,
    );
    const found: PageRef[] = [];
    for (const r of rows) {
      const old = refOf(r.old, r.source_id);
      const to = refOf(r.replacement, r.source_id);
      if (!wanted.has(old.key) || next.has(old.key) || !(await visible(old)) || !(await visible(to))) continue;
      next.set(old.key, to);
      if (!asked.has(to.key)) found.push(to);
    }
    frontier = found;
  }
  return next;
}

/** The pages that replace this one, nearest first; none when the chain runs in a circle. */
function chainOf(key: string, next: ReadonlyMap<string, PageRef>): PageRef[] {
  const seen = new Set([key]);
  const chain: PageRef[] = [];
  for (let to = next.get(key); to !== undefined; to = next.get(to.key)) {
    if (seen.has(to.key)) return [];
    seen.add(to.key);
    chain.push(to);
  }
  return chain;
}

export async function applySuperseded<T extends SupersedableHit>(
  hits: readonly T[],
  opts: SupersededOptions,
): Promise<T[]> {
  const pages = [...groupByPage(hits).values()].flatMap((g) => (g.slug ? [{ ...refOf(g.slug, g.sourceId), rows: g.rows }] : []));
  if (pages.length === 0) return [...hits];
  try {
    const next = await replacements(pages, opts);
    const chains = new Map(pages.map((p) => [p.key, chainOf(p.key, next)] as const));
    const marked = [...hits];
    for (const p of pages) {
      const last = chains.get(p.key)!.at(-1);
      if (last) marked[p.rows[0]!] = { ...marked[p.rows[0]!]!, superseded_by: last.slug };
    }
    const newerThan = (key: string, among: typeof pages) =>
      chains.get(key)!.some((c) => among.some((p) => p.key === c.key));
    if (!pages.some((p, i) => newerThan(p.key, pages.slice(i + 1)))) return marked;

    const named = await opts.named();
    const movable = pages.filter((p) => !named.has(p.key) && !opts.pinned.has(p.key));
    const out = [...marked];
    // One family per page in force: the pages whose chains end at it, and the page itself.
    const familyOf = (key: string) => chains.get(key)!.at(-1)?.key ?? key;
    for (const family of new Set(movable.map((p) => familyOf(p.key)))) {
      const left = movable.filter((p) => familyOf(p.key) === family);
      const places = left.flatMap((p) => p.rows).sort((a, b) => a - b);
      const order: typeof pages = [];
      const before = left.map((p) => p.key).join();
      while (left.length > 0) {
        const free = left.findIndex((p) => !newerThan(p.key, left));
        order.push(...left.splice(free, 1));
      }
      if (order.map((p) => p.key).join() === before) continue;
      order.flatMap((p) => p.rows).forEach((row, i) => {
        const place = places[i]!;
        const { score } = hits[place]!;
        const { explain } = marked[row]!;
        out[place] = { ...marked[row]!, score, ...(explain ? { explain: { ...explain, final: score } } : {}) };
      });
    }
    return out;
  } catch {
    return [...hits];
  }
}
