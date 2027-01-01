/**
 * The batch mentions pass: brings every stored page's gazetteer `mentions`
 * links (gazetteer.ts, link_kind 'plain') up to date with the person and
 * company pages that exist now, the way a fresh write of each page would.
 * A page saved before an entity existed gains its link; a link to an entity
 * renamed, merged or deleted since (no live entity answers to its target any
 * more) goes; a link whose name the page no longer carries goes.
 *
 * Per source: the entity names are read once from that source's own entity
 * pages (a page never links across sources) and compiled once; every live
 * page of the source is scanned in batches, an entity page with its own names
 * left out first, exactly as a write of that page would build its gazetteer. Read-only until applied: the preview
 * counts the pages and links that would change and hashes the plan;
 * `applyMentionsPass` builds the preview again, refuses unless the hash still
 * matches, and writes page by page, each in its own transaction and only
 * while the page still has the content it was planned from (a page written
 * meanwhile was re-derived by its own write and is reported, not touched).
 * Only the gazetteer's own links (link_kind 'plain', link_source 'mentions')
 * are removed; any other mention link is never touched, and a target that
 * already has one is not added again.
 *
 * Stop reasons: `complete`, or `page_limit` when a run reaches
 * MAX_PASS_PAGES (the rest wait for the next run); a source whose entity list
 * hit the gazetteer's cap is named in `gazetteer_capped` (the longest names
 * are kept, as at write time).
 *
 * No background mode: the pass runs when the operator runs it. Applying
 * needs MEMRAIN_GAZETTEER=1, so the writes that follow keep the links
 * current; the preview runs either way.
 */
import { createHash } from "node:crypto";
import type { Storage } from "./storage.ts";
import type { Engine } from "./engine/interface.ts";
import { lockPageSlugs } from "./pages.ts";
import { normalizeAlias } from "./page-aliases.ts";
import {
  MAX_GAZETTEER_ENTRIES, buildGazetteer, compileGazetteer, gazetteerEnabled, gazetteerFromClaims, isUsablePhrase, loadGazetteerClaims, scanCompiled,
  type CompiledGazetteer,
} from "./gazetteer.ts";
import { namedTypes, pageKinds } from "./kinds.ts";

const PAGE_BATCH = 200;
export const MAX_PASS_PAGES = 200_000;

export interface MentionsPassItem { source_id: string; slug: string; content_hash: string; add: string[]; remove: string[] }

export interface MentionsPassPreview {
  sources: number;
  pages_scanned: number;
  pages_changed: number;
  links_to_add: number;
  links_to_remove: number;
  /** Of the removals: links whose target no live entity of the source answers to (renamed, merged or deleted). */
  remove_stale_target: number;
  stop_reason: "complete" | "page_limit";
  gazetteer_capped: string[];
  gazetteer_enabled: boolean;
  sample: string[];
  plan_hash: string;
  items: MentionsPassItem[];
}

export class MentionsPassError extends Error {
  constructor(readonly code: "plan_changed" | "gazetteer_off", message: string) {
    super(message);
  }
}

async function sourcesOf(storage: Storage, sourceId?: string): Promise<string[]> {
  if (sourceId) return [sourceId];
  // scope: operator-only the trusted local pass walks every source, one at a time, each against its own entities
  const r = await storage.engine().query<{ source_id: string }>(`SELECT DISTINCT source_id FROM pages WHERE deleted_at IS NULL ORDER BY source_id`);
  return r.rows.map((x) => x.source_id);
}

/** What the pass would change. Read-only. */
export async function previewMentionsPass(storage: Storage, opts: { sourceId?: string; cap?: number } = {}): Promise<MentionsPassPreview> {
  const cap = opts.cap ?? MAX_GAZETTEER_ENTRIES;
  const engine = storage.engine();
  const out: MentionsPassPreview = {
    sources: 0, pages_scanned: 0, pages_changed: 0, links_to_add: 0, links_to_remove: 0, remove_stale_target: 0,
    stop_reason: "complete", gazetteer_capped: [], gazetteer_enabled: gazetteerEnabled(), sample: [], plan_hash: "", items: [],
  };
  const hash = createHash("sha256");
  for (const source of await sourcesOf(storage, opts.sourceId)) {
    if (out.stop_reason === "page_limit") break;
    out.sources++;
    // "" excludes no page; each entity page gets its own list without its names below.
    const { claims, capped } = await loadGazetteerClaims(storage, "", [source], cap);
    const entries = gazetteerFromClaims(claims, undefined, cap);
    if (capped || entries.length >= cap) out.gazetteer_capped.push(source);
    const compiled = entries.length ? compileGazetteer(entries) : null;
    const claimers = new Set([...claims.values()].flatMap((slugs) => [...slugs]));
    // A page with no name among those read sees the same list a save of it reads. Another
    // leaves its own names out; when a read hit the cap, the row after it may belong in its
    // list, so it reads the list again without itself, as a save does.
    const gazetteerFor = async (slug: string): Promise<CompiledGazetteer | null> => {
      if (!claimers.has(slug)) return compiled;
      const own = capped ? await buildGazetteer(storage, slug, [source], cap) : gazetteerFromClaims(claims, slug, cap);
      return own.length ? compileGazetteer(own) : null;
    };
    const live = new Set(entries.map((e) => e.slug));
    const liveEntities = await engine.query<{ slug: string }>(
      `SELECT slug FROM pages WHERE source_id = $1 AND deleted_at IS NULL AND type = ANY($2::text[])`,
      [source, namedTypes(await pageKinds(engine))],
    );
    for (const r of liveEntities.rows) live.add(r.slug);
    let after = "";
    for (;;) {
      const batch = await engine.query<{ slug: string; markdown_body: string | null; content_hash: string }>(
        `SELECT slug, markdown_body, content_hash FROM pages
          WHERE source_id = $1 AND deleted_at IS NULL AND slug COLLATE "C" > $2
          ORDER BY slug COLLATE "C" LIMIT ${PAGE_BATCH}`,
        [source, after],
      );
      if (batch.rows.length === 0) break;
      const slugs = batch.rows.map((r) => r.slug);
      const edges = await engine.query<{ source_slug: string; target_slug: string; plain: boolean }>(
        `SELECT source_slug, target_slug, (link_kind IS NOT DISTINCT FROM 'plain' AND link_source = 'mentions') AS plain FROM links
          WHERE source_id = $1 AND source_slug = ANY($2::text[]) AND type = 'mentions'`,
        [source, slugs],
      );
      const plainOf = new Map<string, Set<string>>();
      const explicitOf = new Map<string, Set<string>>();
      for (const e of edges.rows) {
        const m = e.plain ? plainOf : explicitOf;
        m.set(e.source_slug, (m.get(e.source_slug) ?? new Set()).add(e.target_slug));
      }
      for (const row of batch.rows) {
        after = row.slug;
        if (out.pages_scanned >= MAX_PASS_PAGES) {
          out.stop_reason = "page_limit";
          break;
        }
        out.pages_scanned++;
        const g = await gazetteerFor(row.slug);
        const want = g ? scanCompiled(row.markdown_body ?? "", g).filter((t) => t !== row.slug) : [];
        const have = plainOf.get(row.slug) ?? new Set<string>();
        const explicit = explicitOf.get(row.slug) ?? new Set<string>();
        const add = want.filter((t) => !have.has(t) && !explicit.has(t)).sort();
        const remove = [...have].filter((t) => !want.includes(t)).sort();
        if (add.length + remove.length === 0) continue;
        out.pages_changed++;
        out.links_to_add += add.length;
        out.links_to_remove += remove.length;
        out.remove_stale_target += remove.filter((t) => !live.has(t)).length;
        out.items.push({ source_id: source, slug: row.slug, content_hash: row.content_hash, add, remove });
        if (out.sample.length < 5) out.sample.push(`${source}:${row.slug}: +${add.length} -${remove.length}`);
        hash.update(`${JSON.stringify([source, row.slug, row.content_hash, add, remove])}\n`);
      }
      if (batch.rows.length < PAGE_BATCH || out.stop_reason === "page_limit") break;
    }
  }
  out.plan_hash = hash.digest("hex").slice(0, 16);
  return out;
}

/**
 * The planned targets that are still an entity page answering to a name in
 * `body`: one renamed, retyped, merged or deleted since the plan was built is
 * left out. Read under the targets' slug locks.
 */
async function stillNamed(tx: Engine, item: MentionsPassItem, body: string): Promise<string[]> {
  if (item.add.length === 0) return [];
  const r = await tx.query<{ slug: string; name: string | null }>(
    // scope: operator-only the trusted local pass re-reads the names of the pages it planned to link, in their own source
    `SELECT p.slug, n.name FROM pages p
      CROSS JOIN LATERAL (SELECT p.title AS name UNION SELECT pa.alias_norm FROM page_aliases pa WHERE pa.slug = p.slug) n
      WHERE p.slug = ANY($1::text[]) AND p.source_id = $2 AND p.deleted_at IS NULL AND p.type = ANY($3::text[])`,
    [item.add, item.source_id, namedTypes(await pageKinds(tx))],
  );
  const claims = new Map<string, Set<string>>();
  for (const row of r.rows) {
    const phrase = normalizeAlias(row.name);
    if (isUsablePhrase(phrase)) claims.set(phrase, (claims.get(phrase) ?? new Set()).add(row.slug));
  }
  const entries = gazetteerFromClaims(claims);
  if (entries.length === 0) return [];
  const named = new Set(scanCompiled(body, compileGazetteer(entries)));
  return item.add.filter((t) => named.has(t));
}

/** Apply the preview's plan, refused unless it still hashes to `expect`. */
export async function applyMentionsPass(storage: Storage, expect: string, opts: { sourceId?: string; cap?: number } = {}): Promise<MentionsPassPreview & { applied: number; changed_since: number }> {
  if (!gazetteerEnabled()) {
    throw new MentionsPassError("gazetteer_off", "MEMRAIN_GAZETTEER is off, so later writes would not keep these links current; turn it on first");
  }
  const p = await previewMentionsPass(storage, opts);
  if (p.plan_hash !== expect) {
    throw new MentionsPassError("plan_changed", `the plan changed since the preview (now ${p.plan_hash}); run the preview again`);
  }
  let applied = 0;
  let changed_since = 0;
  for (const item of p.items) {
    const done = await storage.engine().transaction(async (tx) => {
      await lockPageSlugs(tx, item.slug, ...item.add);
      const row = await tx.query<{ content_hash: string; markdown_body: string | null }>(
        `SELECT content_hash, markdown_body FROM pages WHERE slug = $1 AND source_id = $2 AND deleted_at IS NULL`,
        [item.slug, item.source_id],
      );
      if (row.rows[0]?.content_hash !== item.content_hash) return false;
      await tx.query(
        `DELETE FROM links WHERE source_slug = $1 AND source_id = $2 AND type = 'mentions' AND link_kind = 'plain'
            AND link_source = 'mentions' AND target_slug = ANY($3::text[])`,
        [item.slug, item.source_id, item.remove],
      );
      for (const target of await stillNamed(tx, item, row.rows[0]!.markdown_body ?? "")) {
        await tx.query(
          `INSERT INTO links (source_slug, target_slug, type, inferred_confidence, link_kind, resolution_type, link_source, source_id)
           VALUES ($1, $2, 'mentions', 1.0, 'plain', 'qualified', 'mentions', $3)
           ON CONFLICT (source_slug, target_slug, type, source_id, link_source) DO NOTHING`,
          [item.slug, target, item.source_id],
        );
      }
      return true;
    });
    if (done) applied++;
    else changed_since++;
  }
  return { ...p, applied, changed_since };
}
