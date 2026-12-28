/**
 * The one-time restamp of redaction markers stored before they were keyed
 * (secret-marker-key.ts, migration 262). Runs in the background after a start,
 * until it once found nothing left.
 *
 * Each unit is one transaction: a page with its versions and its recorded
 * secret places, a document with its chunks, or a single row of any other
 * table. The hashes made from the text move with it, so no later run takes the
 * text for new and pays to read or embed it again; vectors stay as they are.
 * No page version is added and no `updated_at` moves: nothing but the marker's
 * digits changed.
 *
 * Interrupted, it goes on at the next start; run twice, it finds nothing. Text
 * a server of the version before wrote after a rollback carries the old form
 * again: its audit rows show that, and the next start runs the restamp again.
 *
 * One server at a time runs it, under a lock that expires when its holder dies.
 *
 * Text a person typed in exactly the old form cannot be told from a marker, so
 * it is restamped too: its sixteen digits change, and nothing keeps the old ones.
 */
import { createHash } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import type { Engine } from "./engine/interface.ts";
import { valueHash } from "./chronicle/ontology.ts";
import { startLockHeartbeat, tryAcquireDbLock } from "./db-lock.ts";
import { EMBED_DIMENSIONS } from "./embedding.ts";
import { embeddingInputHash } from "./embedding-input-hash.ts";
import { compiledTruthHash, pageSourcePath, pageTruthSourcePath, serializeCompiledTruth } from "./page-index.ts";
import { lockPageSlugs } from "./pages.ts";
import { buildContextualPrefix, extractFirstTwoSentences, wrapChunkForEmbedding } from "./search/contextual-embed.ts";
import { keyedFingerprint, keyMarkers } from "./secret-marker-key.ts";
import { contentHash16 } from "./synthesis/atoms.ts";

/** Tables the sweep of single rows leaves out, each with its reason. */
export const NOT_SWEPT: Readonly<Record<string, string>> = {
  pages: "a page unit, under the page's lock",
  page_versions: "a page unit, under the page's lock",
  secret_store_occurrences: "a page unit: the place moves with the text it names",
  secret_store: "sealed values, and the plain lookup nothing shows",
  secret_marker_key: "the key itself",
  access_rule_audit: "an audit log is never rewritten; rules and names only",
  collection_audit: "an audit log is never rewritten; grants and names only",
  connector_audit: "an audit log is never rewritten; account events only",
  member_audit: "an audit log is never rewritten; member events only",
  oauth_enrollment_audit: "an audit log is never rewritten; client settings only",
  oauth_grant_audit: "an audit log is never rewritten; client settings only",
  settings_audit: "an audit log is never rewritten; setting values are redacted by its own rule",
};

const PLAIN_MARKER = String.raw`\[REDACTED:[a-z0-9-]{1,64}:[0-9a-f]{16}\]`;
/** `<kind>:<fingerprint>` lists in the scanner's audit rows. */
const PLAIN_SUMMARY = "(^|, )[a-z0-9-]{1,64}:[0-9a-f]{16}(,| by |$)";
/** The reason a restore gives its version. */
const PLAIN_REASON = "^restore redacted [a-z0-9-]{1,64}:[0-9a-f]{16}$";
/** Whether an SQL text expression holds an old marker. The plain search first: it is far cheaper than the pattern. */
const holds = (expr: string): string => `(strpos(${expr}, '[REDACTED:') > 0 AND ${expr} ~ '${PLAIN_MARKER}')`;

/** A scan of a large table may outlast the interactive limit. */
const SCAN_TIMEOUT = "15min";
/** Rows another writer moved between the scan and their turn are found by the next pass. */
const PASSES = 3;
/** An agent job runs only while its payload matches the digest its grant was given for (agent/authority.ts). */
const JOBS_ONLY = " AND (authority IS NULL OR status NOT IN ('pending', 'running'))";
/** Unique conflict, deadlock, lock timeout, cancelled statement: this unit waits for the next start. */
const SKIP_CODES: ReadonlySet<string> = new Set(["23505", "40P01", "55P03", "57014"]);

const LOCK_ID = "memrain-marker-restamp";
/** How long the lock of a server that died without letting go stands in the way. */
const LOCK_TTL_MINUTES = 5;

export interface RestampResult {
  pages: number;
  documents: number;
  /** Rows of every other table, and audit summaries. */
  rows: number;
  /** Units left for the next start. */
  left: number;
  /** Units with a JSON key that stays in the old form for good (keyStored). */
  kept: number;
}

/** What became of one unit. */
interface Unit {
  changed: boolean;
  kept: boolean;
}
const NOTHING: Unit = { changed: false, kept: false };

const sha256 = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");
const keyed = (text: string | null): string | null => (text === null ? null : keyMarkers(text));

/** Whether some object in the JSON value has the same marker as a key in both forms. */
function keysWouldMerge(value: unknown): boolean {
  if (value === null || typeof value !== "object") return false;
  return Object.entries(value).some(([k, v]) => {
    const next = keyMarkers(k);
    return (next !== k && Object.hasOwn(value, next)) || keysWouldMerge(v);
  });
}

/**
 * `keyMarkers` over a stored column that is, or may hold, JSON. An object with
 * the same marker as a key in both forms would end with one key and lose a
 * value, so such a text keeps all its keys as they are; its values still change.
 * The text is edited and never written from the parsed value: a long number
 * would lose digits.
 */
function keyStored(text: string): string {
  const next = keyMarkers(text);
  if (next === text || !/^\s*[[{]/.test(text)) return next;
  try {
    if (!keysWouldMerge(JSON.parse(text))) return next;
  } catch {
    return next;
  }
  return text.replace(/"[^"\\]*(?:\\.[^"\\]*)*"(\s*:)?/g, (s, key?: string) => (key === undefined ? keyMarkers(s) : s));
}
/** Whether `keyStored` left an old marker in `text`. */
const keepsOld = (text: string): boolean => keyMarkers(text) !== text;

const keySummary = (text: string): string =>
  text.replace(/(^|, )([a-z0-9-]{1,64}:)([0-9a-f]{16})(?=,| by |$)/g, (_m, sep: string, kind: string, fp: string) => sep + kind + keyedFingerprint(fp));
const keyReason = (text: string | null): string | null =>
  text === null ? null : keyMarkers(text).replace(/^(restore redacted [a-z0-9-]{1,64}:)([0-9a-f]{16})$/, (_m, head: string, fp: string) => head + keyedFingerprint(fp));

async function scan<T>(engine: Engine, sql: string, params: unknown[] = []): Promise<T[]> {
  return engine.transaction(async (tx) => {
    await tx.query(`SET LOCAL statement_timeout = '${SCAN_TIMEOUT}'`);
    return (await tx.query<T>(sql, params)).rows;
  });
}

/** Whether stored text may still carry old markers. */
export async function markerRestampDue(engine: Engine): Promise<boolean> {
  const r = await engine.query<{ due: boolean }>(
    // scope: operator-only start-up check over the scanner's own audit rows
    `SELECT restamped_at IS NULL OR EXISTS (
              SELECT 1 FROM ingest_log WHERE source_type LIKE 'secret-%' AND summary ~ $1) AS due
       FROM secret_marker_key WHERE id = 1`,
    [PLAIN_SUMMARY],
  );
  return r.rows[0]?.due === true;
}

/**
 * Restamp everything that is left. Null when a run before this one finished
 * and nothing old was written since; `busy` while another server runs it.
 */
export async function restampMarkers(engine: Engine): Promise<RestampResult | "busy" | null> {
  if (!(await markerRestampDue(engine))) return null;
  const lock = await tryAcquireDbLock(engine, LOCK_ID, LOCK_TTL_MINUTES);
  if (lock === null) return "busy";
  const beat = startLockHeartbeat(lock);
  try {
    // Another server may have finished between the look above and the lock.
    return (await markerRestampDue(engine)) ? await sweep(engine, beat.signal) : null;
  } finally {
    beat.stop();
    await lock.release().catch(() => { /* it expires by itself */ });
  }
}

async function sweep(engine: Engine, signal: AbortSignal): Promise<RestampResult> {
  const out: RestampResult = { pages: 0, documents: 0, rows: 0, left: 0, kept: 0 };
  const unit = async (what: string, run: () => Promise<Unit>): Promise<Unit> => {
    signal.throwIfAborted();
    try {
      return await run();
    } catch (e) {
      const code = String((e as { code?: unknown })?.code ?? "");
      if (!SKIP_CODES.has(code)) throw e;
      // Never the driver's message: it can quote the row.
      console.warn(`[marker_restamp] ${what}: left for the next start (${code})`);
      out.left += 1;
      return NOTHING;
    }
  };

  const slugs = await scan<{ slug: string }>(engine,
    // scope: operator-only start-up job over every stored page
    `SELECT slug FROM pages WHERE ${holds("COALESCE(title, '')")} OR ${holds("markdown_body")} OR ${holds("compiled_truth::text")}
     UNION SELECT slug FROM page_versions WHERE ${holds("body_snapshot")} OR ${holds("COALESCE(compiled_truth_snapshot::text, '')")}
        OR ${holds("COALESCE(change_reason, '')")} OR change_reason ~ '${PLAIN_REASON}'
     UNION SELECT slug FROM secret_store_occurrences WHERE ${holds("marker")}
     ORDER BY 1`);
  for (const { slug } of slugs) {
    const u = await unit("a page", () => restampPage(engine, slug));
    out.pages += Number(u.changed);
    out.kept += Number(u.kept);
  }

  const docs = await scan<{ id: string }>(engine,
    // scope: operator-only start-up job over every stored document
    `SELECT id FROM documents WHERE ${holds("COALESCE(title, '')")} OR ${holds("COALESCE(frontmatter::text, '')")}
     UNION SELECT document_id FROM chunks WHERE document_id IS NOT NULL AND (${holds("content")} OR ${holds("COALESCE(doc_comment, '')")})
     ORDER BY 1`);
  // What a document keeps is counted below, where its row is met again with its other columns.
  for (const { id } of docs) out.documents += Number((await unit("a document", () => restampDocument(engine, id))).changed);

  for (const table of await sweptTables(engine)) {
    const where = table.columns.map((c) => holds(c.text)).join(" OR ");
    let kept = 0;
    for (let pass = 0; pass < PASSES; pass++) {
      const rows = await scan<{ tid: string }>(engine, `SELECT ctid::text AS tid FROM ${table.name} WHERE (${where})${table.only}`);
      if (rows.length === 0) break;
      const before = out.left;
      let changed = 0;
      // Every pass finds a row with a kept key again: the last count is the one that holds.
      kept = 0;
      for (const { tid } of rows) {
        const u = await unit(`a row of ${table.name}`, () => restampRow(engine, table, where, tid));
        changed += Number(u.changed);
        kept += Number(u.kept);
      }
      out.rows += changed;
      if (out.left > before || changed === 0) break;
    }
    out.kept += kept;
  }
  const held = await engine.query<{ n: number }>(
    // scope: operator-only count of agent jobs whose payload is bound to the grant they run under
    `SELECT count(*)::int AS n FROM jobs WHERE NOT (true${JOBS_ONLY}) AND ${holds("payload::text")}`);
  out.left += held.rows[0]!.n;

  // Last: these rows are what tells the next start that a run is due.
  const logs = await scan<{ id: string; summary: string }>(engine,
    // scope: operator-only start-up job over the scanner's own audit rows
    `SELECT id::text AS id, summary FROM ingest_log WHERE source_type LIKE 'secret-%' AND summary ~ $1`, [PLAIN_SUMMARY]);
  for (let i = 0; i < logs.length; i += 500) {
    const batch = logs.slice(i, i + 500);
    await engine.query(
      `UPDATE ingest_log l SET summary = n.summary FROM unnest($1::bigint[], $2::text[]) AS n(id, summary) WHERE l.id = n.id`,
      [batch.map((l) => l.id), batch.map((l) => keySummary(l.summary))]);
  }
  out.rows += logs.length;
  if (out.left === 0) await engine.query(`UPDATE secret_marker_key SET restamped_at = NOW() WHERE id = 1`);
  return out;
}

/** For the server's start: never awaited, never throws. */
export async function restampMarkersInBackground(engine: Engine): Promise<void> {
  try {
    let r = await restampMarkers(engine);
    // The other server finishes it, or dies and its lock runs out: then this one goes on.
    while (r === "busy") {
      await sleep(LOCK_TTL_MINUTES * 60_000, undefined, { ref: false });
      r = await restampMarkers(engine);
    }
    if (r && r.pages + r.documents + r.rows + r.left + r.kept > 0) {
      console.log(`[marker_restamp] ${r.pages} page(s), ${r.documents} document(s) and ${r.rows} other row(s) now carry keyed redaction markers` +
        (r.left > 0 ? `; ${r.left} left for the next start` : "") +
        (r.kept > 0 ? `; ${r.kept} keep an old marker in a JSON key, because the new one is a key there too` : ""));
    }
  } catch (e) {
    // The driver's message can quote the row it failed on.
    console.error(`[marker_restamp] stopped (${String((e as { code?: unknown })?.code ?? (e instanceof Error ? e.name : "error"))}); it goes on at the next start`);
  }
}

/** Copies of a page's body hash, by which a paid reader knows that text it read already: table, slug column. */
const BODY_HASH_COPIES: ReadonlyArray<readonly [string, string]> = [
  ["connector_items", "page_slug"],
  ["facts_page_cuts", "slug"],
  ["loop_extract_scans", "page_slug"],
  ["retrieval_weights", "slug"],
  ["retrieval_feedback", "slug"],
];

/** The stamp of a page's compiled-truth search copy (page-index.ts). */
const truthHash = (title: string | null, slug: string, truth: string): string =>
  compiledTruthHash(serializeCompiledTruth(title, slug, JSON.parse(truth)));

async function restampPage(engine: Engine, slug: string): Promise<Unit> {
  return engine.transaction(async (tx) => {
    await lockPageSlugs(tx, slug);
    const hashes = new Map<string, string>();
    let changed = false;
    let kept = false;
    const page = (await tx.query<{ title: string | null; body: string; truth: string; hash: string; source_id: string }>(
      // scope: operator-only start-up job, the one page it locked
      `SELECT title, markdown_body AS body, compiled_truth::text AS truth, content_hash AS hash, source_id FROM pages WHERE slug = $1 FOR UPDATE`,
      [slug])).rows[0];
    if (page) {
      const next = { title: keyed(page.title), body: keyMarkers(page.body), truth: keyStored(page.truth) };
      kept = keepsOld(next.truth);
      if (next.title !== page.title || next.body !== page.body || next.truth !== page.truth) {
        changed = true;
        if (next.body !== page.body && sha256(page.body) === page.hash) hashes.set(page.hash, sha256(next.body));
        await tx.query(
          `UPDATE pages SET title = $2, markdown_body = $3, compiled_truth = $4::text::jsonb, content_hash = $5 WHERE slug = $1`,
          [slug, next.title, next.body, next.truth, hashes.get(page.hash) ?? page.hash]);
        hashes.set(truthHash(page.title, slug, page.truth), truthHash(next.title, slug, next.truth));
      }
    }
    const versions = await tx.query<{ n: number }>(
      // scope: operator-only start-up job, the versions of the one page it locked
      `SELECT version_n::int AS n FROM page_versions WHERE slug = $1 AND (${holds("body_snapshot")}
          OR ${holds("COALESCE(compiled_truth_snapshot::text, '')")} OR ${holds("COALESCE(change_reason, '')")} OR change_reason ~ '${PLAIN_REASON}')`,
      [slug]);
    for (const { n } of versions.rows) {
      const v = (await tx.query<{ body: string; truth: string | null; reason: string | null; hash: string | null }>(
        // scope: operator-only start-up job, one version of the page it locked
        `SELECT body_snapshot AS body, compiled_truth_snapshot::text AS truth, change_reason AS reason, hash_new AS hash
           FROM page_versions WHERE slug = $1 AND version_n = $2`, [slug, n])).rows[0]!;
      const body = keyMarkers(v.body);
      const truth = v.truth === null ? null : keyStored(v.truth);
      const reason = keyReason(v.reason);
      kept ||= truth !== null && keepsOld(truth);
      if (body === v.body && truth === v.truth && reason === v.reason) continue;
      // A version the audit scrubbed keeps the hash of the text it had, so only a matching hash moves.
      if (v.hash !== null && body !== v.body && sha256(v.body) === v.hash) hashes.set(v.hash, sha256(body));
      await tx.query(
        `UPDATE page_versions SET body_snapshot = $3, compiled_truth_snapshot = $4::text::jsonb, change_reason = $5, hash_new = $6
          WHERE slug = $1 AND version_n = $2`,
        [slug, n, body, truth, reason, v.hash === null ? null : (hashes.get(v.hash) ?? v.hash)]);
      changed = true;
    }
    for (const [from, to] of hashes) if (from !== to) await moveBodyHash(tx, slug, page?.source_id ?? null, from, to);

    const places = await tx.query<{ marker: string }>(
      `SELECT DISTINCT marker FROM secret_store_occurrences WHERE slug = $1 AND ${holds("marker")}`, [slug]);
    if (places.rows.length > 0) {
      const from = places.rows.map((p) => p.marker);
      await tx.query(
        `INSERT INTO secret_store_occurrences (entry_id, slug, field, marker, created_at)
         SELECT o.entry_id, o.slug, o.field, m.keyed, o.created_at
           FROM secret_store_occurrences o JOIN unnest($2::text[], $3::text[]) AS m(plain, keyed) ON m.plain = o.marker
          WHERE o.slug = $1 ON CONFLICT DO NOTHING`, [slug, from, from.map(keyMarkers)]);
      await tx.query(`DELETE FROM secret_store_occurrences WHERE slug = $1 AND marker = ANY($2::text[])`, [slug, from]);
      changed = true;
    }
    return { changed, kept };
  });
}

/** Everything that names this page's text by its hash. `from` is a body hash or the hash of its serialized truth. */
async function moveBodyHash(tx: Engine, slug: string, sourceId: string | null, from: string, to: string): Promise<void> {
  await tx.query(`UPDATE page_versions SET hash_prev = $3 WHERE slug = $1 AND hash_prev = $2`, [slug, from, to]);
  for (const [table, column] of BODY_HASH_COPIES) {
    await tx.query(`UPDATE ${table} SET content_hash = $3 WHERE ${column} = $1 AND content_hash = $2`, [slug, from, to]);
  }
  // The page's own reads, the text it is the first copy of, and pages read as a copy of it (facts-document.ts).
  await tx.query(
    `UPDATE facts_backfill_scans s SET content_hash = $3 WHERE s.content_hash = $2 AND (s.slug = $1 OR s.extractor_version = $1)
        AND NOT EXISTS (SELECT 1 FROM facts_backfill_scans o WHERE o.source_id = s.source_id AND o.slug = s.slug
                           AND o.content_hash = $3 AND o.extractor_version = s.extractor_version)`, [slug, from, to]);
  await tx.query(
    `UPDATE facts_backfill_scans s SET extractor_version = $2 WHERE s.extractor_version = $1
        AND NOT EXISTS (SELECT 1 FROM facts_backfill_scans o WHERE o.source_id = s.source_id AND o.slug = s.slug
                           AND o.content_hash = s.content_hash AND o.extractor_version = $2)`, [`copy:${from}:${slug}`, `copy:${to}:${slug}`]);
  // The stamps by which the search copy counts as current.
  await tx.query(
    `UPDATE documents SET frontmatter = replace(frontmatter::text, $2, $3)::jsonb
      WHERE source_path = ANY($1::text[]) AND strpos(frontmatter::text, $2) > 0`,
    [[pageSourcePath(slug, sourceId), pageTruthSourcePath(slug, sourceId)], from, to]);
  // The document an atom's page was made from remembers the page by its hash (synthesis/atoms-lifecycle.ts).
  if (slug.startsWith("atoms/")) {
    await tx.query(
      `UPDATE documents SET frontmatter = replace(frontmatter::text, $2, $3)::jsonb
        WHERE frontmatter->'atoms_completed_pages' @> jsonb_build_array(jsonb_build_object('slug', $1::text, 'hash', $2::text))`,
      [slug, from, to]);
  }
}

/** The inputs a chunk may have been embedded from, in a fixed order (indexer.ts). */
function embeddingHashes(model: string, title: string | null, first: string, content: string): string[] {
  const prefix = buildContextualPrefix(title, extractFirstTwoSentences(first), { isCode: false });
  const of = (tier: "none" | "deterministic" | "llm", input: string): string =>
    embeddingInputHash({ model, dimensions: EMBED_DIMENSIONS, tier, input, title });
  return [of("none", content), of("llm", content), of("deterministic", wrapChunkForEmbedding(content, prefix, { isCode: false }))];
}

async function restampDocument(engine: Engine, id: string): Promise<Unit> {
  return engine.transaction(async (tx) => {
    // The atoms' page locks first, as the atom writer takes them before the document's row.
    const atoms = await tx.query<{ slug: string }>(
      // scope: operator-only start-up job, the pages made from the one document
      `SELECT slug FROM pages WHERE compiled_truth #>> '{atom_origin,source_ref}' = $1`, [id]);
    await lockPageSlugs(tx, ...atoms.rows.map((a) => a.slug));
    const doc = (await tx.query<{ title: string | null; frontmatter: string | null }>(
      // scope: operator-only start-up job, the one document
      `SELECT title, frontmatter::text AS frontmatter FROM documents WHERE id = $1 FOR UPDATE`, [id])).rows[0];
    if (!doc) return NOTHING;
    const chunks = (await tx.query<{ id: string; content: string; doc_comment: string | null }>(
      // scope: operator-only start-up job, the chunks of the one document
      `SELECT id, content, doc_comment FROM chunks WHERE document_id = $1 ORDER BY chunk_index, id FOR UPDATE`, [id])).rows;
    const vectors = (await tx.query<{ chunk_id: string; model: string; input_hash: string }>(
      `SELECT chunk_id, model, input_hash FROM embeddings WHERE input_hash IS NOT NULL AND chunk_id = ANY($1::text[])`,
      [chunks.map((c) => c.id)])).rows;
    const title = keyed(doc.title);
    const next = new Map(chunks.map((c) => [c.id, keyMarkers(c.content)]));
    const first = chunks[0]?.content ?? "";
    let changed = title !== doc.title;
    for (const c of chunks) {
      const content = next.get(c.id)!;
      const comment = keyed(c.doc_comment);
      if (content === c.content && comment === c.doc_comment) continue;
      changed = true;
      await tx.query(`UPDATE chunks SET content = $2, doc_comment = $3 WHERE id = $1`, [c.id, content, comment]);
    }
    if (changed) {
      const contents = new Map(chunks.map((c) => [c.id, c.content]));
      for (const v of vectors) {
        const at = embeddingHashes(v.model, doc.title, first, contents.get(v.chunk_id)!).indexOf(v.input_hash);
        if (at === -1) continue;
        const hash = embeddingHashes(v.model, title, keyMarkers(first), next.get(v.chunk_id)!)[at]!;
        if (hash !== v.input_hash) await tx.query(`UPDATE embeddings SET input_hash = $2 WHERE chunk_id = $1`, [v.chunk_id, hash]);
      }
    }
    const from = contentHash16(chunks.map((c) => c.content).join("\n\n"));
    const to = contentHash16([...next.values()].join("\n\n"));
    let frontmatter = doc.frontmatter === null ? null : keyStored(doc.frontmatter);
    if (from !== to) {
      frontmatter = frontmatter?.replaceAll(`"${from}"`, `"${to}"`) ?? null;
      await moveDocumentHash(tx, id, from, to);
    }
    if (title !== doc.title || frontmatter !== doc.frontmatter) {
      changed = true;
      await tx.query(`UPDATE documents SET title = $2, frontmatter = $3::text::jsonb WHERE id = $1`, [id, title, frontmatter]);
    }
    return { changed, kept: false };
  });
}

/** What synthesis keeps by the hash of the document's text it read. */
async function moveDocumentHash(tx: Engine, id: string, from: string, to: string): Promise<void> {
  await tx.query(`UPDATE synth_atoms SET source_hash = $3 WHERE source_ref = $1 AND source_hash = $2`, [id, from, to]);
  await tx.query(`UPDATE synth_takes SET source_hash = $3 WHERE source_ref = $1 AND source_hash = $2`, [id, from, to]);
  await tx.query(`UPDATE synth_failures SET content_hash = $3 WHERE doc_id = $1 AND content_hash = $2`, [id, from, to]);
  await tx.query(
    `UPDATE synth_worth_verdicts v SET content_hash = $3 WHERE v.source_ref = $1 AND v.content_hash = $2
        AND NOT EXISTS (SELECT 1 FROM synth_worth_verdicts o WHERE o.source_ref = $1 AND o.content_hash = $3)`, [id, from, to]);
  const atPlace = (column: string): string => `${column} #>> '{atom_origin,source_ref}' = $1 AND ${column} #>> '{atom_origin,source_hash}' = $2`;
  const moved = (column: string): string => `jsonb_set(${column}, '{atom_origin,source_hash}', to_jsonb($3::text))`;
  const atoms = await tx.query<{ slug: string; title: string | null; source_id: string; was: string; truth: string }>(
    // scope: operator-only start-up job, the pages made from the one document
    `SELECT slug, title, source_id, compiled_truth::text AS was, ${moved("compiled_truth")}::text AS truth
       FROM pages WHERE ${atPlace("compiled_truth")}`, [id, from, to]);
  // scope: operator-only start-up job, the pages made from the one document
  await tx.query(`UPDATE pages SET compiled_truth = ${moved("compiled_truth")} WHERE ${atPlace("compiled_truth")}`, [id, from, to]);
  // scope: operator-only start-up job, the versions of the pages made from the one document
  await tx.query(`UPDATE page_versions SET compiled_truth_snapshot = ${moved("compiled_truth_snapshot")} WHERE ${atPlace("compiled_truth_snapshot")}`, [id, from, to]);
  // Their search copies stay current, or the next reconcile embeds each of them again.
  for (const a of atoms.rows) await moveBodyHash(tx, a.slug, a.source_id, truthHash(a.title, a.slug, a.was), truthHash(a.title, a.slug, a.truth));
}

interface SweptTable {
  /** Quoted. */
  name: string;
  /** `text` is the column as text; `set` writes parameter `p` back to it. */
  columns: Array<{ name: string; text: string; set: (p: string) => string }>;
  /** An extra condition, starting with AND. */
  only: string;
}

/** Every other table with a column that can hold text, read from the catalog: a table added later is swept too. */
export async function sweptTables(engine: Engine): Promise<SweptTable[]> {
  const r = await engine.query<{ t: string; c: string; udt: string }>(
    `SELECT c.table_name AS t, c.column_name AS c, c.udt_name AS udt
       FROM information_schema.columns c JOIN information_schema.tables b USING (table_schema, table_name)
      WHERE c.table_schema = 'public' AND b.table_type = 'BASE TABLE' AND c.is_generated = 'NEVER'
        AND c.udt_name IN ('text', 'varchar', 'bpchar', 'json', 'jsonb', '_text', '_varchar') AND c.table_name <> ALL($1::text[])
      ORDER BY 1, c.ordinal_position`,
    [Object.keys(NOT_SWEPT)]);
  const tables = new Map<string, SweptTable>();
  const quote = (name: string): string => `"${name.replaceAll('"', '""')}"`;
  for (const { t, c, udt } of r.rows) {
    const table = tables.get(t) ?? { name: quote(t), columns: [], only: t === "jobs" ? JOBS_ONLY : "" };
    tables.set(t, table);
    const col = quote(c);
    table.columns.push(udt.startsWith("_")
      ? { name: c, text: `COALESCE(to_jsonb(${col})::text, '')`, set: (p) => `${col} = ARRAY(SELECT jsonb_array_elements_text(${p}::text::jsonb))` }
      : { name: c, text: `COALESCE(${col}::text, '')`, set: (p) => `${col} = ${p}::text${udt.startsWith("json") ? `::${udt}` : ""}` });
  }
  return [...tables.values()];
}

async function restampRow(engine: Engine, table: SweptTable, where: string, tid: string): Promise<Unit> {
  return engine.transaction(async (tx) => {
    const row = (await tx.query<Record<string, string>>(
      `SELECT ${table.columns.map((c, i) => `${c.text} AS c${i}`).join(", ")} FROM ${table.name}
        WHERE ctid = $1::text::tid AND (${where})${table.only} FOR UPDATE`, [tid])).rows[0];
    if (!row) return NOTHING;
    let kept = false;
    const params: unknown[] = [tid];
    const sets: string[] = [];
    const set = (sql: (p: string) => string, value: unknown): void => { sets.push(sql(`$${params.push(value)}`)); };
    const was = new Map(table.columns.map((c, i) => [c.name, row[`c${i}`]!]));
    for (const c of table.columns) {
      const text = was.get(c.name)!;
      const next = keyStored(text);
      kept ||= keepsOld(next);
      if (next === text) continue;
      set(c.set, next);
      if (table.name === '"synth_takes"' && c.name === "claim_text") {
        // A grade counts for a take only while it names the hash of the claim it judged (synthesis/takes-owner.ts).
        await tx.query(
          `UPDATE synth_take_grades SET evidence_signature = $3::text || substr(evidence_signature, 72)
            WHERE take_id = (SELECT id FROM synth_takes WHERE ctid = $1::text::tid) AND left(evidence_signature, 71) = $2`,
          [tid, `claim:${sha256(text)}:`, `claim:${sha256(next)}:`]);
      }
      if (table.name !== '"entity_facts"') continue;
      const hashed = c.name === "value" ? "value_hash" : c.name === "slot_value" ? "slot_value_hash" : null;
      if (hashed !== null && was.get(hashed) === valueHash(text)) set((p) => `${hashed} = ${p}::text`, valueHash(next));
      // A claim someone withdrew stays withdrawn when it is extracted again.
      if (c.name === "fact") {
        await tx.query(
          `INSERT INTO fact_withdrawals SELECT (jsonb_populate_record(w, jsonb_build_object('claim_key', memrain_fact_claim_key($2)))).*
             FROM fact_withdrawals w WHERE w.source_id = $3 AND w.entity_slug = $4 AND w.claim_key = memrain_fact_claim_key($1)
           ON CONFLICT DO NOTHING`, [text, next, was.get("source_id"), was.get("entity_slug")]);
      }
    }
    if (sets.length === 0) return { changed: false, kept };
    await tx.query(`UPDATE ${table.name} SET ${sets.join(", ")} WHERE ctid = $1::text::tid`, params);
    return { changed: true, kept };
  });
}
