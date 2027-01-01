/**
 * Entity extractor — deterministic regex-based recogniser for the three
 * entity types memrain tracks today:
 *
 *   1. wikilink — `[[Name]]` or `[[Name|alias]]` references in markdown
 *      bodies. The canonical key is the target ("Name"), not the alias.
 *   2. tag — frontmatter `tags:` array OR inline `#hashtag` style tags.
 *   3. date — ISO `YYYY-MM-DD` substrings (calendar-day granularity).
 *
 * No LLM calls. The trade-off is precision: we catch obvious entities
 * cheaply and reproducibly, and miss anything that requires NER. A future
 * LLM-classifier can ride on top if the recall ceiling becomes a problem.
 */

import { createHash } from "node:crypto";
import type { Engine } from "./engine/interface.ts";

export type EntityType =
  | "wikilink"
  | "tag"
  | "date"
  // Code call-graph types (migration 014). Extracted by core/code-entities.ts
  // from tree-sitter parses of TypeScript / Python source. Indexed via the
  // same entities + entity_mentions tables as the markdown types — graph
  // queries (`code-callers Foo`) are SQL on entity_mentions filtered by
  // entity_id, so adding new entity types is purely a schema-CHECK widening.
  | "code-def"
  | "code-ref"
  | "code-caller"
  | "code-callee";

/**
 * The types extractEntities() emits. The entity re-extract replaces exactly
 * these on a chunk; the code-* mentions belong to the tree-sitter indexer and
 * must survive it.
 */
export const TEXT_ENTITY_TYPES: readonly EntityType[] = ["wikilink", "tag", "date"];

export interface ExtractedEntity {
  type: EntityType;
  /** Canonical key — lowercased for tags, original-case otherwise. */
  name: string;
  /** What appeared in the source text (for context snippets later). */
  surfaceForm: string;
}

// The `(?<!\[)` guard only skips start positions that can never win anyway: if
// `[[` matches at p and s[p-1] is `[`, the leftmost match already starts at
// p-1 (the target class accepts `[`). Without it, a run of `[` re-scans the
// whole tail from every offset.
//
// The guard alone does not make the scan linear — both unbounded runs did.
// Neither class excludes the characters an adversarial body is made of, so each
// run walks to the END OF THE BODY before failing, and does that from every one
// of the n start positions:
//   - `[[a|` repeated: the target stops at the `|` after one char, then the
//     alias class `[^\]]` (which excludes only `]`) runs to the end.
//   - `[[a` repeated: the target class `[^\]|\n]` accepts `[` and `a`, so the
//     target itself runs to the end.
// Measured on extractWikilinks: `[[a|` at 32 K chars = 725 ms, 64 K = 2.85 s,
// 128 K = 11.7 s, 256 K = 51.0 s; `[[a` at 192 K chars = 69 s. Both square
// cleanly (ratio ~4.0 per doubling). Making the runs atomic does not help —
// the cost is the forward walk, not give-back. Only a length bound removes it.
//
// The bounds lose no real entity: a page slug is capped at 256 (MAX_SLUG_LEN in
// core/links.ts), so a longer target could never resolve to a page, and the
// sibling scanner in core/links.ts uses the same 256/512 pair. The alias is
// display text only — this extractor reads m[1] and never m[2] — so its looser
// 512 is pure cost control. `{0,512}` rather than `{1,512}` keeps `[[a|]]`
// matching exactly as before.
const WIKILINK_RE = /(?<!\[)\[\[([^\]|\n]{1,256})(\|[^\]]{0,512})?\]\]/g;
const HASHTAG_RE = /(?:^|\s)#([a-z][\w/-]*)\b/gi;
const DATE_RE = /\b(\d{4}-\d{2}-\d{2})\b/g;

function uniqByKey<T>(items: readonly T[], key: (t: T) => string): T[] {
  const seen = new Set<string>();
  const out: T[] = [];
  for (const it of items) {
    const k = key(it);
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(it);
  }
  return out;
}

export function extractWikilinks(text: string): ExtractedEntity[] {
  const out: ExtractedEntity[] = [];
  for (const m of text.matchAll(WIKILINK_RE)) {
    const target = (m[1] ?? "").trim();
    if (!target) continue;
    out.push({
      type: "wikilink",
      name: target,
      surfaceForm: m[0] ?? "",
    });
  }
  return uniqByKey(out, (e) => `${e.type}::${e.name}`);
}

export function extractHashtags(text: string): ExtractedEntity[] {
  const out: ExtractedEntity[] = [];
  for (const m of text.matchAll(HASHTAG_RE)) {
    const tag = (m[1] ?? "").trim().toLowerCase();
    if (!tag) continue;
    out.push({ type: "tag", name: tag, surfaceForm: `#${tag}` });
  }
  return uniqByKey(out, (e) => `${e.type}::${e.name}`);
}

export function extractFrontmatterTags(
  fm: Record<string, unknown>,
): ExtractedEntity[] {
  const tagsField = fm["tags"];
  const out: ExtractedEntity[] = [];
  const push = (raw: string) => {
    const t = raw.trim().toLowerCase();
    if (!t) return;
    out.push({ type: "tag", name: t, surfaceForm: raw });
  };
  if (Array.isArray(tagsField)) {
    for (const v of tagsField) {
      if (typeof v === "string") push(v);
    }
  } else if (typeof tagsField === "string") {
    // Some frontmatters store tags as a single comma-separated string.
    for (const piece of tagsField.split(",")) push(piece);
  }
  return uniqByKey(out, (e) => `${e.type}::${e.name}`);
}

export function extractDates(text: string): ExtractedEntity[] {
  const out: ExtractedEntity[] = [];
  for (const m of text.matchAll(DATE_RE)) {
    const iso = m[1] ?? "";
    if (!isPlausibleDate(iso)) continue;
    out.push({ type: "date", name: iso, surfaceForm: iso });
  }
  return uniqByKey(out, (e) => `${e.type}::${e.name}`);
}

function isPlausibleDate(iso: string): boolean {
  // Accept 1900-01-01..2099-12-31. Cheap reject of obviously-bogus matches
  // like 0000-00-00 that show up in template files.
  const m = iso.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return false;
  const [, yStr, moStr, dStr] = m;
  const y = Number(yStr ?? "");
  const mo = Number(moStr ?? "");
  const d = Number(dStr ?? "");
  if (y < 1900 || y > 2099) return false;
  if (mo < 1 || mo > 12) return false;
  if (d < 1 || d > 31) return false;
  return true;
}

/**
 * Extract everything we recognise from a chunk's text + the document's
 * frontmatter. Frontmatter tags are added once at the document level; we
 * pass them in so the indexer can attach to the first chunk only.
 */
export function extractEntities(
  text: string,
  frontmatter: Record<string, unknown> = {},
): ExtractedEntity[] {
  const all = [
    ...extractWikilinks(text),
    ...extractHashtags(text),
    ...extractFrontmatterTags(frontmatter),
    ...extractDates(text),
  ];
  return uniqByKey(all, (e) => `${e.type}::${e.name}`);
}

/** A letter, digit or mark outside ASCII: the readable part of an id drops it, so the id needs a hash. */
const OTHER_LETTER_RE = /(?![\0-\x7F])[\p{L}\p{N}\p{M}]/u;

export function hasOtherLetters(name: string): boolean {
  return OTHER_LETTER_RE.test(name);
}

export function entityId(type: EntityType, name: string): string {
  // Stable, short, easy to grep. Keep names in the id for readability — it's a
  // local single-user db so we don't need cryptographic guarantees.
  // Measured linear through entityId: 0.5 ms at 800 K chars, ratio 1.96 on a
  // doubling (`-`*n and `!`*n both). The `-+` run the rule warns about is
  // unreachable here — the `[^a-z0-9]+` collapse on the line above turns every
  // run of non-alphanumerics into a single `-`, so the trim never sees two
  // adjacent dashes to back over. Same shape as slugifyTitle in
  // core/synthesis/atoms.ts.
  const norm = name.normalize("NFC").toLowerCase();
  const safe = norm
    .replace(/[^a-z0-9]+/g, "-")
    // eslint-disable-next-line regexp/no-super-linear-move
    .replace(/(^-+|-+$)/g, "")
    .slice(0, 60);
  const id = `ent_${type}_${safe || "x"}`;
  if (!hasOtherLetters(norm)) return id;
  const key = norm.replace(/[^\p{L}\p{N}\p{M}]+/gu, "-");
  return `${id}_${createHash("sha256").update(key).digest("hex").slice(0, 12)}`;
}

/**
 * The id each entity is stored under. A name with letters outside a-z that was
 * stored before ids carried a hash keeps its old id, so no second row appears
 * for it; every other name has the id entityId() gives.
 */
export async function storedEntityIds(
  engine: Engine,
  entities: ReadonlyArray<{ type: EntityType; name: string }>,
): Promise<string[]> {
  const names = [...new Set(entities.filter((e) => hasOtherLetters(e.name)).map((e) => e.name))];
  const stored = new Map<string, string>();
  if (names.length > 0) {
    const r = await engine.query<{ id: string; type: string; name: string }>(
      "SELECT id, type, name FROM entities WHERE name = ANY($1::text[]) ORDER BY id",
      [names],
    );
    for (const row of r.rows) stored.set(`${row.type}\0${row.name}`, row.id);
  }
  return entities.map((e) => stored.get(`${e.type}\0${e.name}`) ?? entityId(e.type, e.name));
}

/**
 * Store the mentions of a document's chunks, in two statements however many
 * there are. Names are shared between documents, so they go in by id order:
 * two writers that insert the same names in different orders would otherwise
 * wait for each other. The first surface form of a name in a chunk wins.
 */
export async function writeMentions(
  tx: Engine,
  chunks: ReadonlyArray<{ chunkId: string; entities: readonly ExtractedEntity[] }>,
): Promise<void> {
  const rows = chunks.flatMap((c) => c.entities.map((e) => ({ chunkId: c.chunkId, ...e })));
  if (rows.length === 0) return;
  const ids = await storedEntityIds(tx, rows);
  await tx.query(
    `INSERT INTO entities (id, type, name)
     SELECT DISTINCT ON (id) id, type, name
       FROM unnest($1::text[], $2::text[], $3::text[]) WITH ORDINALITY AS i(id, type, name, n)
      ORDER BY id, n
     ON CONFLICT (id) DO NOTHING`,
    [ids, rows.map((r) => r.type), rows.map((r) => r.name)],
  );
  await tx.query(
    `INSERT INTO entity_mentions (chunk_id, entity_id, surface_form)
     SELECT DISTINCT ON (chunk_id, entity_id) chunk_id, entity_id, surface_form
       FROM unnest($1::text[], $2::text[], $3::text[]) WITH ORDINALITY AS i(chunk_id, entity_id, surface_form, n)
      ORDER BY chunk_id, entity_id, n
     ON CONFLICT (chunk_id, entity_id) DO NOTHING`,
    [rows.map((r) => r.chunkId), ids, rows.map((r) => r.surfaceForm)],
  );
}

/** The name a mention spells (`[[Name|label]]`, `#name`), over its `surface_form` column. */
export function mentionNameSql(column: string): string {
  return `btrim(regexp_replace(${column}, '^(\\[\\[|#)|(\\|[^\\]]*)?\\]\\]$', '', 'g'))`;
}

/**
 * Rows that several names with letters outside a-z were stored under before
 * ids carried a hash. A page leaves such a row when it is indexed again.
 */
export async function countSharedEntityRows(engine: Engine): Promise<number> {
  const r = await engine.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM (
       SELECT m.entity_id FROM entity_mentions m JOIN entities e ON e.id = m.entity_id
        WHERE e.type = ANY($1::text[]) AND e.id !~ '_[0-9a-f]{12}$'
        GROUP BY m.entity_id
       HAVING count(DISTINCT ${mentionNameSql("m.surface_form")}) > 1
          AND bool_or(${mentionNameSql("m.surface_form")} ~ '[^\\x01-\\x7F]')) shared`,
    [TEXT_ENTITY_TYPES],
  );
  return r.rows[0]?.n ?? 0;
}
