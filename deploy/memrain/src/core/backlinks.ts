/**
 * Backlinks — find what points at a given target.
 *
 *   - `wikilink` (the default "what links here" lookup) reads the page-scoped
 *     `links` table: the requested name is resolved to its canonical slug with
 *     the same resolver the wikilink write path uses (redirects, exact,
 *     declared alias, tail/prefix, trigram), and every live page with an edge
 *     to that slug is returned. Slugs keep non-Latin scripts, so a Cyrillic
 *     target resolves to its own page.
 *   - `tag` / `date` read the chunk-scoped entities + entity_mentions tables,
 *     matched on the exact `(type, name)` entity id.
 */
import { andFolderDoc, andFolderSlug } from "./folder-access.ts";
import type { Storage } from "./storage.ts";
import { andSourceScope } from "./source-scope.ts";
import { entityId, hasOtherLetters, mentionNameSql, storedEntityIds, type EntityType } from "./entities.ts";
import { slugifyTarget } from "./links.ts";
import { takePageOpenSql } from "./synthesis/takes-owner.ts";
import { makeSlugResolver } from "./slug-canonicalize.ts";
import { pageSourcePath } from "./page-index.ts";

export interface BacklinkHit {
  /** Null for a page that has no search document yet; `sourcePath` still names it. */
  documentId: string | null;
  sourcePath: string;
  title: string | null;
  /**
   * `wikilink`: number of link edges (one per link type) from this page to the
   * target. `tag` / `date`: chunks in this document mentioning the entity.
   */
  mentionCount: number;
  /**
   * `wikilink`: the target slug the edge points at. `tag` / `date`: first-seen
   * surface form (helps disambiguate aliases like `[[Foo|F]]`).
   */
  surfaceForm: string;
}

export interface BacklinksOptions {
  /** Target type. Defaults to `wikilink` — the "what links here" lookup over page links. */
  type?: EntityType;
  /** Limit on rows returned. Default 50. */
  limit?: number;
  /**
   * Tenant source scope (migration 047). When set, the slug resolution, the
   * link edges and the linking pages (or, for `tag` / `date`, the documents)
   * are filtered to `source_id = ANY(...)`. Omitted -> unscoped; `[]` -> nothing.
   */
  sourceIds?: string[];
  includeOverflow?: boolean;
  excludeDiary?: boolean;
  /**
   * `wikilink` only: return nothing when the name resolves to, or slugifies
   * as, a target this predicate rejects. Checked against every target the
   * edges are matched on, so an alias cannot route around it.
   */
  excludeTarget?: (slug: string) => boolean;
}

export async function findBacklinks(
  storage: Storage,
  name: string,
  opts: BacklinksOptions = {},
): Promise<BacklinkHit[]> {
  const type = opts.type ?? "wikilink";
  const requested = opts.limit ?? 50;
  const limit = requested + (opts.includeOverflow ? 1 : 0);
  if (requested < 1 || requested > 1000) {
    throw new Error(`backlinks: limit must be in [1, 1000] (got ${limit})`);
  }
  if (type !== "wikilink") {
    return findMentionBacklinks(storage, type, name, limit, opts.sourceIds, opts.excludeDiary);
  }
  const pages = await findPageBacklinks(storage, name, limit, opts.sourceIds, opts.excludeTarget, opts.excludeDiary);
  if (pages === null) return [];
  // Vault documents carry their [[links]] only as entity mentions; page
  // links cover pages and non-Latin names. Merge both, page edges first.
  // entityId() truncates long names, so their mention ids would match
  // unrelated pages.
  const mentionsReliable = name.length <= 60;
  const mentions = mentionsReliable
    ? await findMentionBacklinks(storage, type, name, limit, opts.sourceIds, opts.excludeDiary)
    : [];
  const seen = new Set(pages.map((h) => h.sourcePath));
  return [...pages, ...mentions.filter((h) => !seen.has(h.sourcePath))]
    .sort((a, b) => b.mentionCount - a.mentionCount)
    .slice(0, limit);
}

async function findMentionBacklinks(
  storage: Storage,
  type: EntityType,
  name: string,
  limit: number,
  sourceIds: string[] | undefined,
  excludeDiary?: boolean,
): Promise<BacklinkHit[]> {
  const db = storage.raw();
  const eid = entityId(type, name);
  const params: unknown[] = [[eid], limit];
  let oldId = "";
  if (hasOtherLetters(name)) {
    // The row the name was stored under before ids carried a hash is shared by
    // every such name; only its mentions that spell this one count.
    const [stored] = await storedEntityIds(db, [{ type, name }]);
    params[0] = [eid, stored];
    params.push(eid, name.trim());
    oldId = ` AND (em.entity_id = $3
      OR ${mentionNameSql("em.surface_form")} = $4)`;
  }
  // Tenant scope (mig047): filter the joined documents (nullable source_id)
  // whenever a list is given; `[]` matches nothing.
  const scopeFilter = andSourceScope("d.source_id", sourceIds, params);

  // A mention in a page's search mirror is that page's: closed with it, before anything is counted.
  const open = takePageOpenSql("mp", excludeDiary);
  // scope: upstream a fence over the mirrors of documents the scope filter above already narrowed
  const mirroredPageOpen = open === "" ? "" : ` AND NOT EXISTS (SELECT 1 FROM pages mp
      WHERE d.source_path ~* '^page(-truth)?://' AND mp.source_id = COALESCE(d.source_id, 'default')
        AND mp.slug = memrain_doc_slug(d.source_id, d.source_path) AND NOT (TRUE${open}))`;

  const result = await db.query<{
    document_id: string;
    source_path: string;
    title: string | null;
    mention_count: number;
    surface_form: string;
  }>(
    `SELECT
       d.id           AS document_id,
       d.source_path  AS source_path,
       d.title        AS title,
       COUNT(*)::int  AS mention_count,
       MIN(em.surface_form) AS surface_form
     FROM entity_mentions em
     JOIN chunks c   ON c.id = em.chunk_id
     JOIN documents d ON d.id = c.document_id
     WHERE em.entity_id = ANY($1::text[])${oldId}${scopeFilter}${andFolderDoc("d")}${mirroredPageOpen}${excludeDiary ? " AND d.source_path NOT LIKE '%/life/diary/%'" : ''}
     GROUP BY d.id, d.source_path, d.title
     ORDER BY mention_count DESC, d.title NULLS LAST, d.source_path
     LIMIT $2`,
    params,
  );

  return result.rows.map((r) => ({
    documentId: r.document_id,
    sourcePath: r.source_path,
    title: r.title,
    mentionCount: r.mention_count,
    surfaceForm: r.surface_form,
  }));
}

/**
 * Pages linking to `name`'s canonical slug, read from the `links` table. The
 * slugified name is queried alongside the resolved slug so an edge left on a
 * dangling (unresolved) target still counts.
 */
async function findPageBacklinks(
  storage: Storage,
  name: string,
  limit: number,
  sourceIds: string[] | undefined,
  excludeTarget: ((slug: string) => boolean) | undefined,
  excludeDiary?: boolean,
): Promise<BacklinkHit[] | null> {
  const trimmed = name.trim();
  const fallback = slugifyTarget(trimmed);
  if (fallback === "unknown") return [];
  const resolver = makeSlugResolver(
    storage,
    "",
    sourceIds !== undefined ? { sourceIds } : {},
  );
  const resolved = await resolver.resolve(trimmed);
  const targets = [...new Set([resolved.slug, fallback])];
  if (excludeTarget && targets.some(excludeTarget)) return null;

  const params: unknown[] = [targets, limit];
  const linkScope = andSourceScope("l.source_id", sourceIds, params);
  const pageScope = andSourceScope("p.source_id", sourceIds, params);
  const tests = `${andFolderSlug("tp.source_id", "tp.slug")}${takePageOpenSql("tp", excludeDiary)}`;
  // An edge into a closed page is closed with it: the answer names the target. A dangling target names no page.
  // scope: upstream a fence over the targets of links the scope filter above already narrowed
  const targetOpen = tests === "" ? "" : ` AND NOT EXISTS (SELECT 1 FROM pages tp WHERE tp.slug = l.target_slug AND NOT (TRUE${tests}))`;
  const db = storage.engine();
  const result = await db.query<{
    slug: string;
    source_id: string | null;
    title: string | null;
    mention_count: number;
    target_slug: string;
  }>(
    `SELECT
       p.slug         AS slug,
       p.source_id    AS source_id,
       p.title        AS title,
       COUNT(*)::int  AS mention_count,
       MIN(l.target_slug) AS target_slug
     FROM links l
     JOIN pages p ON p.slug = l.source_slug AND p.source_id = l.source_id AND p.deleted_at IS NULL
     WHERE l.target_slug = ANY($1::text[])${linkScope}${pageScope}${andFolderSlug("p.source_id", "p.slug")}${takePageOpenSql("p", excludeDiary)}${targetOpen}${excludeDiary ? " AND p.slug NOT LIKE 'life/diary/%'" : ''}
     GROUP BY p.slug, p.source_id, p.title
     ORDER BY mention_count DESC, max(l.id) DESC, p.slug, p.source_id
     LIMIT $2`,
    params,
  );
  if (result.rows.length === 0) return [];

  // Report the page's mirror document id when it has one.
  const paths = result.rows.map((r) => pageSourcePath(r.slug, r.source_id));
  const docParams: unknown[] = [paths];
  const docScope = andSourceScope("source_id", sourceIds, docParams);
  const docs = await db.query<{ id: string; source_path: string }>(
    `SELECT id, source_path FROM documents
      WHERE source_path = ANY($1::text[])${docScope}${andFolderDoc("documents")}
      ORDER BY id`,
    docParams,
  );
  const docIdByPath = new Map<string, string>();
  for (const d of docs.rows) {
    if (!docIdByPath.has(d.source_path)) docIdByPath.set(d.source_path, d.id);
  }

  return result.rows.map((r, i) => ({
    documentId: docIdByPath.get(paths[i]!) ?? null,
    sourcePath: paths[i]!,
    title: r.title,
    mentionCount: r.mention_count,
    surfaceForm: r.target_slug,
  }));
}
