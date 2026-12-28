/**
 * Model-read opt-out: the one rule every phase that sends stored page text to
 * a model checks before it reads (connector facts, the facts backfill and
 * on-write extraction, dream synthesis, thin-page enrichment, reflections,
 * patterns, drift, the chronicle, the reply judge, the paid contextual tier
 * and the background think runs).
 *
 * A page opts out when
 *   - its truth says `facts_extraction: false` (or no / off / 0), or
 *   - its truth names an ingest tier that keeps models away: `record`,
 *     `private` or `none` (connectors/mail-tiers.ts), or
 *   - its body opens with frontmatter that sets `facts_extraction: false`.
 * A file document opts out by its own frontmatter (the same two keys); a page
 * mirror document (`page://`, `page-truth://`) by its page.
 *
 * Search, embeddings and the keyword index are not model reads: an opted-out
 * page is stored, embedded and found as before. An answer a person asks for
 * (think, Ask, an MCP client, an agent run) can still quote it.
 */
import type { Engine } from "./engine/interface.ts";

/** Ingest tiers whose pages no model reads. */
export const OPT_OUT_TIERS = ["record", "private", "none"] as const;

const OFF_VALUES: ReadonlySet<string> = new Set(["false", "no", "off", "0"]);

/** Trims what the SQL side trims (space, tab, CR, LF), so a value reads the same in both. */
function trimmed(value: string): string {
  const space = (c: string | undefined) => c === " " || c === "\t" || c === "\r" || c === "\n";
  let start = 0;
  let end = value.length;
  while (start < end && space(value[start])) start++;
  while (end > start && space(value[end - 1])) end--;
  return value.slice(start, end);
}

function off(value: unknown): boolean {
  return value === false || value === 0 || (typeof value === "string" && OFF_VALUES.has(trimmed(value).toLowerCase()));
}

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

/** Why a truth or frontmatter object opts out: its tier, `facts_extraction`, or null. */
function metaReason(meta: Record<string, unknown> | null): string | null {
  if (meta === null) return null;
  const tier = meta["ingest_tier"];
  if (typeof tier === "string" && (OPT_OUT_TIERS as readonly string[]).includes(tier)) return tier;
  return off(meta["facts_extraction"]) ? "facts_extraction" : null;
}

/**
 * A `facts_extraction: false` (or no / off / 0, quoted or not, with a trailing
 * comment or not, key in any case) line at the start of a line in the opening
 * frontmatter block: no line before it is `---`. One pattern, read by
 * TypeScript here and by Postgres in pageOptOutSql, so the two never disagree.
 */
const BODY_OPT_OUT_RE = String.raw`^---[ \t]*\r?\n(?:(?!---)[^\n]*\n)*facts_extraction[ \t]*:[ \t]*(?:["'][ \t]*)?(?:false|no|off|0)[ \t]*(?:["'][ \t]*)?(?:#[^\n]*)?\r?(?:\n|$)`;
const BODY_OPT_OUT = new RegExp(BODY_OPT_OUT_RE, "i");

/** A body whose frontmatter sets `facts_extraction: false`. */
export function bodyOptsOut(body: string | null | undefined): boolean {
  return typeof body === "string" && body.startsWith("---") && BODY_OPT_OUT.test(body);
}

export interface OptOutInput {
  compiled_truth?: unknown;
  markdown_body?: string | null;
  /** A document's own frontmatter. */
  frontmatter?: unknown;
}

/**
 * Why no model may read this page or document: the tier (`record`,
 * `private`, `none`), `facts_extraction` (the truth or a document's
 * frontmatter says so), `frontmatter` (the body's frontmatter says so), or
 * null when it may be read.
 */
export function optOutReason(p: OptOutInput): string | null {
  return metaReason(record(p.compiled_truth)) ?? metaReason(record(p.frontmatter)) ?? (bodyOptsOut(p.markdown_body) ? "frontmatter" : null);
}

export function modelReadOptedOut(p: OptOutInput): boolean {
  return optOutReason(p) !== null;
}

function alias(a: string): string {
  if (!/^[a-z_]\w*$/i.test(a)) throw new Error("invalid SQL alias");
  return a;
}

const OFF_SQL = `(${[...OFF_VALUES].map((v) => `'${v}'`).join(",")})`;
const TIERS_SQL = `(${OPT_OUT_TIERS.map((t) => `'${t}'`).join(",")})`;

function metaSql(json: string): string {
  return `(lower(btrim(COALESCE(${json}->>'facts_extraction', ''), ' ' || chr(9) || chr(13) || chr(10))) IN ${OFF_SQL}
           OR COALESCE(${json}->>'ingest_tier', '') IN ${TIERS_SQL})`;
}

/** SQL twin of metaReason over a jsonb expression: the tier, 'facts_extraction', or NULL. */
function metaReasonSql(json: string): string {
  return `CASE WHEN COALESCE(${json}->>'ingest_tier', '') IN ${TIERS_SQL} THEN ${json}->>'ingest_tier'
               WHEN lower(btrim(COALESCE(${json}->>'facts_extraction', ''), ' ' || chr(9) || chr(13) || chr(10))) IN ${OFF_SQL} THEN 'facts_extraction' END`;
}

/** SQL twin of optOutReason for an opted-out `pages` row `a` (read only where pageOptOutSql holds). */
export function pageOptOutReasonSql(a: string): string {
  return `COALESCE(${metaReasonSql(`${alias(a)}.compiled_truth`)}, 'frontmatter')`;
}

/** SQL twin of optOutReason for an opted-out `documents` row `d`: its page's reason, else its own frontmatter's. */
export function docOptOutReasonSql(d: string): string {
  const doc = alias(d);
  return `COALESCE((SELECT ${pageOptOutReasonSql("mro")} FROM pages mro
                     WHERE ${doc}.source_path ~ '^page(-truth)?://' AND mro.slug = (${mirrorPageSlugSql(doc)})
                       AND mro.source_id = COALESCE(${doc}.source_id, 'default') AND ${pageOptOutSql("mro")}),
                   ${metaReasonSql(`${doc}.frontmatter`)}, 'frontmatter')`;
}

/** SQL true when the `pages` row `a` opts out (truth or body frontmatter). */
export function pageOptOutSql(a: string): string {
  const p = alias(a);
  return `(${metaSql(`${p}.compiled_truth`)}
           OR (left(${p}.markdown_body, 3) = '---' AND ${p}.markdown_body ~* '${BODY_OPT_OUT_RE.replace(/'/g, "''")}'))`;
}

/** SQL true when a model may read the `pages` row `a`. */
export function modelReadablePageSql(a: string): string {
  return `NOT ${pageOptOutSql(a)}`;
}

/**
 * The page slug a `page://` or `page-truth://` document mirrors (`d` its
 * alias): the path after the scheme, less a non-default source's own prefix.
 */
export function mirrorPageSlugSql(d: string): string {
  const doc = alias(d);
  const path = `regexp_replace(${doc}.source_path, '^page(-truth)?://', '')`;
  return `CASE WHEN COALESCE(${doc}.source_id, 'default') <> 'default'
    AND left(${path}, length(${doc}.source_id) + 1) = ${doc}.source_id || '/'
    THEN substring(${path} FROM length(${doc}.source_id) + 2) ELSE ${path} END`;
}

/**
 * Every slug a page behind the document `d` can have: the page it mirrors, or
 * a file that keeps the slug as its path. A match on a path built from the
 * page row needs this beside it as `p.slug IN (…)`: no index serves the built
 * path, so alone it reads every page of the source for each document.
 */
export function documentPageSlugsSql(d: string): string {
  const path = `${alias(d)}.source_path`;
  return `${mirrorPageSlugSql(d)}, ${path}, left(${path}, -3), left(${path}, -9)`;
}

/** SQL true when the `documents` row `d` opts out: its own frontmatter, or the page it mirrors. */
export function docOptOutSql(d: string): string {
  const doc = alias(d);
  return `(${metaSql(`${doc}.frontmatter`)}
           OR (${doc}.source_path ~ '^page(-truth)?://' AND EXISTS (
             SELECT 1 FROM pages mro
              WHERE mro.slug = (${mirrorPageSlugSql(doc)})
                AND mro.source_id = COALESCE(${doc}.source_id, 'default')
                AND ${pageOptOutSql("mro")})))`;
}

/**
 * SQL true when the source of the `synth_takes` row `t` opts out: a document
 * (`source_ref` = its id) or a page whose takes fence it came from
 * (`source_ref` = the page slug).
 */
export function takeSourceOptOutSql(t: string): string {
  const take = alias(t);
  // scope: upstream an opt-out check on the take's own source; it only narrows the caller's read
  return `(EXISTS (SELECT 1 FROM documents tod WHERE tod.id = ${take}.source_ref AND ${docOptOutSql("tod")})
           OR EXISTS (SELECT 1 FROM pages top WHERE top.slug = ${take}.source_ref AND ${pageOptOutSql("top")}))`;
}

/**
 * SQL true when the source of the `entity_facts` row `f` opts out: the page it
 * was written on or names, or the document of the chunk it was drawn from. A
 * page that opts out later takes its earlier facts with it.
 */
export function factSourceOptOutSql(f: string): string {
  const fact = alias(f);
  // scope: upstream an opt-out check on the fact's own source; it only narrows the caller's read
  return `(EXISTS (SELECT 1 FROM pages fop WHERE fop.slug IN (${fact}.source_markdown_slug, ${fact}.source_slug) AND ${pageOptOutSql("fop")})
           OR EXISTS (SELECT 1 FROM chunks foc JOIN documents fod ON fod.id = foc.document_id
                       WHERE foc.id = ${fact}.source_chunk_id AND ${docOptOutSql("fod")}))`;
}

/** SQL true when a model may read the `documents` row `d`. */
export function modelReadableDocSql(d: string): string {
  return `NOT ${docOptOutSql(d)}`;
}

/**
 * The search hits whose document opts out are dropped, for a background run
 * that hands them to a model. A page path (`page://`, `page-truth://`) is also
 * judged by its page directly, so a page whose mirror is missing (a graph hit
 * built from the page, a mirror not indexed yet) is not let through; a path
 * that could name either a default page `a/b` or page `b` of source `a` is
 * dropped when either opts out.
 */
export async function dropOptedOutHits<T extends { sourcePath: string }>(engine: Engine, hits: T[]): Promise<T[]> {
  if (hits.length === 0) return hits;
  const paths = [...new Set(hits.map((h) => h.sourcePath))];
  const rest = `regexp_replace(x.p, '^page(-truth)?://', '')`;
  const r = await engine.query<{ source_path: string }>(
    // scope: upstream the caller already scoped these hits; this only drops opted-out ones
    `SELECT d.source_path FROM documents d WHERE d.source_path = ANY($1::text[]) AND ${docOptOutSql("d")}
     UNION
     SELECT x.p FROM unnest($1::text[]) AS x(p)
      WHERE x.p ~ '^page(-truth)?://' AND EXISTS (
        SELECT 1 FROM pages mro
         WHERE ((mro.source_id = 'default' AND mro.slug = ${rest})
                OR (strpos(${rest}, '/') > 0 AND mro.source_id = split_part(${rest}, '/', 1)
                    AND mro.slug = substring(${rest} FROM strpos(${rest}, '/') + 1)))
           AND ${pageOptOutSql("mro")})`,
    [paths],
  );
  if (r.rows.length === 0) return hits;
  const out = new Set(r.rows.map((row) => row.source_path));
  return hits.filter((h) => !out.has(h.sourcePath));
}

/** Whether a document about to be indexed opts out: its frontmatter, or the page it mirrors. */
export async function documentOptedOut(
  engine: Engine,
  doc: { sourcePath: string; sourceId: string | null; frontmatter: Record<string, unknown> },
): Promise<boolean> {
  if (metaReason(doc.frontmatter) !== null) return true;
  if (!/^page(?:-truth)?:\/\//.test(doc.sourcePath)) return false;
  const r = await engine.query<{ out: boolean }>(
    // scope: operator-only the indexer classifies the one document it is writing, by its own path
    `SELECT ${docOptOutSql("d")} AS out FROM (SELECT $1::text AS source_path, $2::text AS source_id, '{}'::jsonb AS frontmatter) d`,
    [doc.sourcePath, doc.sourceId],
  );
  return r.rows[0]?.out === true;
}
