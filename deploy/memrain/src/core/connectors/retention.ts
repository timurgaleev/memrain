/**
 * Deletion, retention and disconnect for connector pages.
 *
 * An item deleted at the provider (a deletion it reports, a full relisting or
 * a 410 resync that no longer has it, a probe that answers "not found") takes
 * its page with it whatever anyone wrote on it, but recoverably: the page and
 * its parts are soft-deleted the way page_delete leaves a page — a tombstone
 * version, `deleted_at` set, history kept, out of search, its fence facts retired
 * — and what was derived from its documents goes with them: facts and
 * chronicle rows drawn from its chunks, its chronicle rows, and what synthesis
 * distilled, the atom and concept pages it published soft-deleted alongside
 * (all of it derived; a restored page back in search can be distilled again,
 * and the next concepts run rebuilds a concept page from the atoms left).
 * page_restore brings a page back until the purge hard-deletes it once it has
 * been deleted longer than PAGE_SOFT_DELETE_TTL_HOURS, retiring the facts
 * written on it then (softDeleteUpstreamPage). The parts a shrunk item no
 * longer has go the same way (deleteStaleParts).
 *
 * Retention and the owner's own "delete everything" are hard: the page goes
 * with everything derived from it — page history, search documents, chunks
 * and their embeddings, facts written from the page or its chunks, chronicle
 * events drawn from its chunks, links it is the provenance of, the slug-keyed
 * leftovers a purge also clears, and what synthesis distilled from it: atoms,
 * the atom pages the atoms phase published, takes, concepts narrated over a
 * deleted atom and their pages, and the contradiction rows that snapshot a
 * deleted claim. A synthesized page someone edited is kept and counted in the
 * receipt, so human-written text is never destroyed. Facts are deleted, not
 * retired: a retired fact still holds the text.
 *
 * Retention never deletes what a person wrote: a page whose latest connector
 * write was followed by a version an authenticated caller wrote (not one of
 * the brain's own writers; see humanEdited), or that still carries a person's
 * notes under a later import, is detached instead, with its parts.
 * Its compiled truth keeps everything but the connector's claim
 * (`origin: connector_detached`, no `last_activity_at`), so no sweep, upstream
 * deletion or disconnect reaches it again, and the page keeps its text, its
 * history and its untrusted provenance. The detach is a new page version and
 * a text-free `connector-detach` receipt.
 *
 * A page split into parts (`compiled_truth.part_of` names it) goes together
 * with its parts. Each item goes in its own transaction, which also writes a
 * receipt to the ingest log (`connector-delete`) that holds counts and hashes
 * only — no slug, title, address or text — so the deletion is provable
 * without keeping what was deleted.
 *
 * Every delete is fenced to one account: the source must be a connector
 * source, and the page must be that source's page with compiled truth
 * `origin: connector` and this account's ref. A handwritten page, another
 * account's page or any page elsewhere is refused and left untouched.
 *
 * A sync run that wants to delete more than the guard allows (default 200
 * items, or 5% of the account's pages once a run deletes at least 10) is held
 * until the owner confirms; the guard beats the delete. That holds for
 * upstream deletions and for pages aging out of their retention window alike.
 */
import { createHash } from "node:crypto";
import type { Storage } from "../storage.ts";
import type { Engine } from "../engine/interface.ts";
import { lockPageSlugs, softDeleteLockedPage } from "../pages.ts";
import { leftovers } from "../pages-purge.ts";
import { pageSourcePath, pageTruthSourcePath } from "../page-index.ts";
import { bumpDocumentClock, bumpPageGeneration } from "../generation.ts";
import { logIngest } from "../ingest-log.ts";
import { OperationError } from "../operation-error.ts";
import { holdsTextSql, OWN_TEXT_END } from "../own-text.ts";
import { PART_WRITERS, partPages } from "../part-pages.ts";
import { deadlockSafeTransaction } from "../retry.ts";
import { slugifyTitle } from "../synthesis/atoms.ts";
import { UPSTREAM_DELETE_WRITER } from "../synthesis/concepts.ts";
import { ATOM_PAGE_SOURCE, deleteSynthesisDerived, dropHeldTakes } from "../synthesis/derived-cleanup.ts";
import { purgeSecretOriginals } from "../secret-store.ts";
import { shortHash, SOURCE_KIND_FOR, type ConnectorDataKind } from "./model.ts";
import {
  DELETION_STATES,
  holdOrphanRetentionDeletes,
  holdRetentionDeletes,
  refreshHeldNotice,
  releaseRetentionHolds,
  RETENTION_CONFIRMED,
  RETENTION_HELD,
  KEPT,
  MASS_DELETE,
  RETENTION_KEPT,
  RunEnded,
  STAYS_BY_ITSELF,
} from "./sync-store.ts";

export const CONNECTOR_DELETE_SOURCE_TYPE = "connector-delete";
export const CONNECTOR_DETACH_SOURCE_TYPE = "connector-detach";
/** compiled_truth.origin of a connector page a person edited and retention handed over to the brain. */
export const DETACHED_ORIGIN = "connector_detached";
const DETACH_WRITER = "retention-detach";

export interface ConnectorScope {
  sourceId: string;
  /** accountRef() of the connected account. */
  accountRef: string;
}

export interface DeleteCounts {
  versions: number;
  documents: number;
  chunks: number;
  embeddings: number;
  facts: number;
  timeline_events: number;
  links: number;
  leftovers: number;
  /** Synthesis atoms distilled from the page's documents, and the atom pages published from them. */
  atoms: number;
  atom_pages: number;
  /** Atom pages claiming the origin that were edited by hand or are not atoms; left in place. */
  atom_pages_kept: number;
  takes: number;
  contradictions: number;
  /** Concepts narrated over a deleted atom (rebuilt by the next concepts run), and their pages. */
  concepts: number;
  concept_pages: number;
  concept_pages_kept: number;
}

export interface HardDeleteResult {
  deleted: boolean;
  /** Why nothing was deleted. */
  refused?: "not_connector_page" | "changed" | "human_edited";
  /** Retention found a person's edit: the page and its parts were detached from the connector instead. */
  detached?: boolean;
  counts: DeleteCounts;
}

// A github source holds the CLI's pages too; those carry no connector origin, so ownedPageScope never matches them.
const CONNECTOR_SOURCE_KINDS = new Set([...Object.values(SOURCE_KIND_FOR), "github"]);

const EMPTY_COUNTS: DeleteCounts = {
  versions: 0, documents: 0, chunks: 0, embeddings: 0, facts: 0, timeline_events: 0, links: 0, leftovers: 0,
  atoms: 0, atom_pages: 0, atom_pages_kept: 0, takes: 0, contradictions: 0,
  concepts: 0, concept_pages: 0, concept_pages_kept: 0,
};

/** The page predicate every delete shares: this source, a connector page, this account. */
const ownedPageScope = `p.source_id = $1 AND p.compiled_truth->>'origin' = 'connector' AND p.compiled_truth->>'account' = $2`;

// The connector wrote the page itself at some time. A part is told by it besides its header, which anyone can copy: a
// person's page that names an item is not the item's. A prune keeps each writer's newest version, a rename takes them along.
// scope: upstream who wrote the page that the query around it selects within one account
export const connectorWrote = `EXISTS (SELECT 1 FROM page_versions cw WHERE cw.slug = p.slug AND cw.written_by LIKE '${PART_WRITERS.part_of}' AND cw.written_by_principal IS NULL)`;

function hash(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex").slice(0, 16);
}

async function assertConnectorSource(engine: Engine, sourceId: string): Promise<void> {
  const r = await engine.query<{ kind: string }>(`SELECT kind FROM sources WHERE id = $1`, [sourceId]);
  const kind = r.rows[0]?.kind;
  if (kind === undefined || !CONNECTOR_SOURCE_KINDS.has(kind)) {
    throw new OperationError(
      "invalid_params",
      `source '${sourceId}' is not a connector source`,
      "Connector deletion runs only on a source of kind mailbox, calendar, chat, meeting, drive or github.",
    );
  }
}

async function count(tx: Engine, sql: string, params: unknown[]): Promise<number> {
  return (await tx.query<{ n: number }>(sql, params)).rows[0]?.n ?? 0;
}

/**
 * Delete one page and everything derived from it, inside `tx`, adding to
 * `counts`. Returns the ids of the page's search documents.
 */
async function deletePageDerived(tx: Engine, slug: string, sourceId: string, counts: DeleteCounts): Promise<{ docIds: string[]; concepts: string[] }> {
  const paths = [pageSourcePath(slug, sourceId), pageTruthSourcePath(slug, sourceId)];
  const docIds = (await tx.query<{ id: string }>(
    `SELECT id FROM documents WHERE source_path = ANY($1::text[]) AND COALESCE(source_id, 'default') = $2`,
    [paths, sourceId],
  )).rows.map(r => r.id);
  const chunkIds = (await tx.query<{ id: string }>(
    // scope: upstream document ids come from the source-scoped read above
    `SELECT id FROM chunks WHERE document_id = ANY($1::text[])`, [docIds],
  )).rows.map(r => r.id);

  // scope: upstream the slug is a page the caller locked as this source's own; every version of it goes
  counts.versions += await count(tx, `SELECT count(*)::int AS n FROM page_versions WHERE slug = $1`, [slug]);
  counts.embeddings += await count(tx, `SELECT count(*)::int AS n FROM embeddings WHERE chunk_id = ANY($1::text[])`, [chunkIds]);
  counts.chunks += chunkIds.length;
  const factIds = (await tx.query<{ id: string }>(
    `DELETE FROM entity_facts f
      WHERE ((f.source_markdown_slug = $1 OR (f.source_markdown_slug IS NULL AND f.source_slug = $1))
             AND COALESCE(f.source_id, 'default') = $2)
         OR f.source_chunk_id = ANY($3::text[])
     RETURNING f.id::text AS id`,
    [slug, sourceId, chunkIds])).rows.map(r => r.id);
  counts.facts += factIds.length;
  counts.timeline_events += await count(tx,
    // scope: upstream owned slug and its chunk ids; everything drawn from them goes
    `WITH d AS (DELETE FROM timeline_events WHERE slug = $1 OR source_chunk_id = ANY($2::text[]) RETURNING 1)
     SELECT count(*)::int AS n FROM d`,
    [slug, chunkIds]);
  counts.links += await count(tx,
    // scope: upstream links the owned slug is the source or provenance of
    `WITH d AS (DELETE FROM links WHERE source_slug = $1 OR origin_slug = $1 RETURNING 1)
     SELECT count(*)::int AS n FROM d`,
    [slug]);
  const concepts = await deleteSynthesisDerived(tx, docIds, [slug], factIds, counts);
  await dropHeldTakes(tx, docIds);
  counts.documents += await count(tx,
    // scope: upstream document ids come from the source-scoped read above
    `WITH d AS (DELETE FROM documents WHERE id = ANY($1::text[]) RETURNING 1) SELECT count(*)::int AS n FROM d`,
    [docIds]);
  const rest = await leftovers(tx, [slug], true);
  counts.leftovers += rest.raw_data_rows + rest.tags_rows + rest.slug_aliases_rows + rest.volunteer_event_rows
    + rest.hot_memory_rows + rest.synthesis_evidence_rows + rest.held_rows + rest.merge_record_rows;
  await purgeSecretOriginals(tx, [slug]);
  await tx.query(`DELETE FROM pages WHERE slug = $1`, [slug]);
  return { docIds, concepts };
}

/**
 * Pages a synthesis phase wrote and nobody edited: every version by `writer`.
 * Locks every page matching `where` first and only then reads their versions,
 * so an edit committed while this waited for a lock is seen and keeps its
 * page. Returns the deletable ones with their sources and how many were kept.
 */
async function automaticPages(tx: Engine, where: string, params: unknown[], type: string, prefix: string, writer: string): Promise<{ pages: Array<{ slug: string; source_id: string }>; kept: number }> {
  // scope: upstream callers pass the page predicate: the account's source for atom pages, and for
  // concept pages the brain-wide synthesis output narrated over an atom this delete removed
  const candidates = (await tx.query<{ slug: string }>(`SELECT p.slug FROM pages p WHERE ${where}`, params)).rows.map(r => r.slug);
  if (candidates.length === 0) return { pages: [], kept: 0 };
  await lockPageSlugs(tx, ...candidates);
  const locked = params.length + 1;
  // scope: upstream the same caller predicate, narrowed to the pages just locked
  const rows = (await tx.query<{ slug: string; source_id: string; automatic: boolean }>(
    `SELECT p.slug, p.source_id,
            (p.type = '${type}' AND p.slug LIKE '${prefix}%'
             AND NOT EXISTS (SELECT 1 FROM page_versions v WHERE v.slug = p.slug
                              AND v.written_by IS DISTINCT FROM '${writer}')) AS automatic
       FROM pages p WHERE ${where} AND p.slug = ANY($${locked}::text[]) ORDER BY p.slug`,
    [...params, candidates],
  )).rows;
  const pages = rows.filter(r => r.automatic).map(r => ({ slug: r.slug, source_id: r.source_id }));
  return { pages, kept: rows.length - pages.length };
}

/**
 * Whether any of `slugs` holds what a person wrote: notes the connector's own
 * write carried along (outside text cannot hold their mark), or an edit since
 * the connector last wrote it, a version newer than the page's latest connector
 * write that arrived on a credential. `written_by` is a label any caller picks,
 * so only the credential decides: an authenticated caller is a person whatever writer name it used,
 * while the brain's own writers that touch other pages (secrets-audit
 * redactions, enrichment, the importers and the cycle) carry no principal, so a
 * redaction or an enrichment pass never keeps an aged page alive. The
 * synthesis generators stamp `operator`, but only on the pages they publish,
 * never on a connector page; nothing a caller cannot choose tells them from
 * the operator, so an `operator` version always counts.
 */
async function humanEdited(tx: Engine, slugs: readonly string[]): Promise<boolean> {
  const connectorWrite = (v: string) => `(${v}.written_by LIKE 'connector-%' AND ${v}.written_by_principal IS NULL AND ${holdsTextSql(v)})`;
  const r = await tx.query(
    // scope: upstream slugs are the owned page and its parts, locked by the caller
    `SELECT 1 FROM page_versions v
      WHERE v.slug = ANY($1::text[]) AND v.written_by_principal IS NOT NULL
        AND v.version_n > COALESCE((SELECT max(c.version_n) FROM page_versions c
                                     WHERE c.slug = v.slug AND ${connectorWrite("c")}), 0)
     UNION ALL
     SELECT 1 FROM pages p JOIN page_versions v ON v.slug = p.slug
      WHERE p.slug = ANY($1::text[]) AND strpos(p.markdown_body, $2) > 0 AND strpos(v.body_snapshot, $2) > 0 AND ${connectorWrite("v")}
      LIMIT 1`,
    [[...slugs], OWN_TEXT_END],
  );
  return r.rows.length > 0;
}

/**
 * Hand `slugs` over to the brain: drop the connector's claim and expiry from
 * their compiled truth, as a new version of each, keeping text and history.
 */
async function detachPages(tx: Engine, slugs: readonly string[]): Promise<void> {
  for (const slug of slugs) {
    const page = (await tx.query<{ markdown_body: string; content_hash: string; compiled_truth: Record<string, unknown>; source_id: string; version_n: number }>(
      // scope: upstream the slug is an owned page or part the caller locked
      `SELECT p.markdown_body, p.content_hash, p.compiled_truth, p.source_id,
              COALESCE((SELECT max(v.version_n) FROM page_versions v WHERE v.slug = p.slug), 0)::int AS version_n
         FROM pages p WHERE p.slug = $1`,
      [slug],
    )).rows[0];
    if (page === undefined) continue;
    const { last_activity_at: _expiry, ...kept } = page.compiled_truth;
    const truth = JSON.stringify({ ...kept, origin: DETACHED_ORIGIN });
    await tx.query(`UPDATE pages SET compiled_truth = $2::text::jsonb, updated_at = NOW() WHERE slug = $1`, [slug, truth]);
    await tx.query(
      `INSERT INTO page_versions
         (slug, version_n, hash_prev, hash_new, body_snapshot, compiled_truth_snapshot, written_by, source_id, written_by_principal, change_reason)
       VALUES ($1, $2, $3, $3, $4, $5::text::jsonb, $6, $7, NULL, $8)`,
      [slug, Number(page.version_n) + 1, page.content_hash, page.markdown_body, truth, DETACH_WRITER, page.source_id,
        "retention kept a page edited by hand and detached it from its connector"],
    );
    await bumpPageGeneration(tx, slug);
  }
}

/**
 * The pages synthesis published from what a delete removed, locked, that
 * nobody edited: atom pages the atoms phase wrote from `docIds` in this
 * source, and concept pages of the deleted `concepts`. Pages someone edited,
 * or any other page claiming the same origin, are kept and counted.
 */
async function publishedSynthesisPages(
  tx: Engine,
  sourceId: string,
  docIds: readonly string[],
  concepts: readonly string[],
  counts: DeleteCounts,
): Promise<{ atoms: Array<{ slug: string; source_id: string }>; concepts: Array<{ slug: string; source_id: string }> }> {
  const out: { atoms: Array<{ slug: string; source_id: string }>; concepts: Array<{ slug: string; source_id: string }> } = { atoms: [], concepts: [] };
  if (docIds.length > 0) {
    const atoms = await automaticPages(tx,
      // The body is read only under atoms/: a connector source holds many long pages.
      `p.source_id = $1 AND (p.compiled_truth->'atom_origin'->>'source_ref' = ANY($2::text[])
         OR (p.slug LIKE 'atoms/%' AND ${ATOM_PAGE_SOURCE} = ANY($2::text[])))`,
      [sourceId, [...docIds]], "atom", "atoms/", "extract-atoms");
    counts.atom_pages_kept += atoms.kept;
    out.atoms = atoms.pages;
  }
  if (concepts.length > 0) {
    const pageSlugs = concepts.map(c => `concepts/${slugifyTitle(c)}`);
    const conceptPages = await automaticPages(tx, `p.slug = ANY($1::text[])`, [pageSlugs], "concept", "concepts/", "synthesize-concepts");
    counts.concept_pages_kept += conceptPages.kept;
    out.concepts = conceptPages.pages;
  }
  return out;
}

/**
 * Lock this account's connector page `slug` and its parts inside `tx`, and
 * read them under the locks: null when the page is not this account's. A part
 * written while this waited for the locks is locked too before it is read, so
 * nothing later reads a version an unlocked writer could still change.
 */
async function lockOwnedItem(
  tx: Engine,
  scope: ConnectorScope,
  slug: string,
): Promise<{ contentHash: string; parts: Array<{ slug: string; content_hash: string }> } | null> {
  const partsSql = `SELECT p.slug, p.content_hash FROM pages p WHERE ${ownedPageScope} AND p.compiled_truth->>'part_of' = $3 AND ${connectorWrote} ORDER BY p.slug`;
  const readParts = async () => (await tx.query<{ slug: string; content_hash: string }>(partsSql, [scope.sourceId, scope.accountRef, slug])).rows;
  const seen = new Set((await readParts()).map(r => r.slug));
  await lockPageSlugs(tx, slug, ...seen);
  const page = (await tx.query<{ content_hash: string }>(
    `SELECT p.content_hash FROM pages p WHERE p.slug = $3 AND ${ownedPageScope} FOR UPDATE`,
    [scope.sourceId, scope.accountRef, slug],
  )).rows[0];
  if (page === undefined) return null;
  let parts = await readParts();
  const late = parts.map(r => r.slug).filter(s => !seen.has(s));
  if (late.length > 0) {
    await lockPageSlugs(tx, ...late);
    parts = await readParts();
  }
  return { contentHash: page.content_hash, parts };
}

/**
 * Delete one owned connector page and the atom pages the atoms phase
 * published from its documents, inside `tx`. Only an atom page every version
 * of which the atoms phase wrote goes; one someone edited, or any other page
 * claiming the same origin, is kept and counted.
 */
async function deleteOwnedPage(
  tx: Engine,
  scope: ConnectorScope,
  slug: string,
  expected: { contentHash?: string; partHashes?: ReadonlyMap<string, string> } = {},
  keepEdited = false,
): Promise<DeleteCounts | "changed" | "detached" | null> {
  const item = await lockOwnedItem(tx, scope, slug);
  if (item === null) return null;
  if (expected.contentHash !== undefined && item.contentHash !== expected.contentHash) return "changed";
  // Each part must still be what the caller saw when it pinned them.
  const partRows = item.parts;
  if (expected.partHashes !== undefined && (partRows.length !== expected.partHashes.size
    || partRows.some(r => expected.partHashes!.get(r.slug) !== r.content_hash))) return "changed";
  const parts = partRows.map(r => r.slug);
  if (keepEdited && await humanEdited(tx, [slug, ...parts])) {
    await detachPages(tx, [slug, ...parts]);
    return "detached";
  }
  const counts: DeleteCounts = { ...EMPTY_COUNTS };
  const { docIds, concepts } = await deletePageDerived(tx, slug, scope.sourceId, counts);
  for (const part of parts) {
    const derived = await deletePageDerived(tx, part, scope.sourceId, counts);
    docIds.push(...derived.docIds);
    concepts.push(...derived.concepts);
  }
  const published = await publishedSynthesisPages(tx, scope.sourceId, docIds, concepts, counts);
  for (const atom of published.atoms) {
    await deletePageDerived(tx, atom.slug, atom.source_id, counts);
    counts.atom_pages++;
  }
  for (const concept of published.concepts) {
    await deletePageDerived(tx, concept.slug, concept.source_id, counts);
    counts.concept_pages++;
  }
  if (counts.documents > 0) await bumpDocumentClock(tx);
  return counts;
}

/**
 * Hard-delete one connector page of this account, with a text-free receipt.
 * A page that is not this account's connector page is refused untouched. For
 * retention, a page a person edited is detached instead (see the header).
 * `fence` runs last, as in deleteStaleParts.
 */
export async function hardDeleteConnectorPage(
  storage: Storage,
  scope: ConnectorScope,
  item: {
    slug: string;
    /** An item deleted at the provider is soft-deleted instead (softDeleteUpstreamPage). */
    reason: "retention" | "disconnect";
    externalId?: string;
    expectedContentHash?: string;
    /** The page's parts by slug, as the caller saw them; any difference refuses the delete. */
    expectedPartHashes?: ReadonlyMap<string, string>;
  },
  fence?: (tx: Engine) => Promise<void>,
): Promise<HardDeleteResult> {
  const engine = storage.engine();
  await assertConnectorSource(engine, scope.sourceId);
  return deadlockSafeTransaction(engine, async (tx) => {
    const counts = await deleteOwnedPage(tx, scope, item.slug, {
      ...(item.expectedContentHash === undefined ? {} : { contentHash: item.expectedContentHash }),
      ...(item.expectedPartHashes === undefined ? {} : { partHashes: item.expectedPartHashes }),
    }, item.reason === "retention");
    if (counts === null) return { deleted: false, refused: "not_connector_page", counts: { ...EMPTY_COUNTS } };
    if (counts === "changed") return { deleted: false, refused: "changed", counts: { ...EMPTY_COUNTS } };
    if (counts === "detached") {
      await logIngest(tx, {
        source_type: CONNECTOR_DETACH_SOURCE_TYPE,
        source_id: scope.sourceId,
        source_ref: `${item.reason}:${scope.accountRef}:${hash(`slug:${item.slug}`)}`,
        pages_updated: [],
        summary: JSON.stringify({ reason: item.reason, account: scope.accountRef, page: hash(`slug:${item.slug}`) }),
      });
      await fence?.(tx);
      return { deleted: false, refused: "human_edited", detached: true, counts: { ...EMPTY_COUNTS } };
    }
    await logIngest(tx, {
      source_type: CONNECTOR_DELETE_SOURCE_TYPE,
      source_id: scope.sourceId,
      source_ref: `${item.reason}:${scope.accountRef}:${hash(`slug:${item.slug}`)}`,
      pages_updated: [],
      summary: JSON.stringify({
        reason: item.reason,
        account: scope.accountRef,
        page: hash(`slug:${item.slug}`),
        ...(item.externalId === undefined ? {} : { item: shortHash(`item:${item.externalId}`) }),
        counts,
      }),
    });
    await fence?.(tx);
    return { deleted: true, counts };
  });
}

/**
 * Soft-delete the parts of `parentSlug` that its latest split no longer has,
 * as an upstream deletion does (softDeleteUpstreamPage), in one transaction and
 * with one text-free receipt. Called after the item's new parts and contents
 * page are written, so nothing still links to what goes; a later write that
 * needs a part again revives it. A part somebody else wrote on is left (part-pages.ts).
 * Fenced like every connector delete: only this
 * account's connector pages in a connector source; on any other source it does
 * nothing. `fence` runs last in the transaction, after its page locks: it
 * throws when the caller may no longer write.
 */
export async function deleteStaleParts(
  storage: Storage,
  scope: ConnectorScope,
  parentSlug: string,
  keep: readonly string[],
  fence?: (tx: Engine) => Promise<void>,
): Promise<{ parts: number }> {
  const engine = storage.engine();
  const none = { parts: 0 };
  const kind = (await engine.query<{ kind: string }>(`SELECT kind FROM sources WHERE id = $1`, [scope.sourceId])).rows[0]?.kind;
  if (kind === undefined || !CONNECTOR_SOURCE_KINDS.has(kind)) return none;
  const staleSql = `SELECT p.slug FROM pages p WHERE ${ownedPageScope} AND p.compiled_truth->>'part_of' = $3
                     AND p.deleted_at IS NULL AND NOT (p.slug = ANY($4::text[])) ORDER BY p.slug`;
  const params = [scope.sourceId, scope.accountRef, parentSlug, [...keep]];
  // Most writes have nothing stale: check before opening a transaction.
  if ((await engine.query(staleSql, params)).rows.length === 0) return none;
  return deadlockSafeTransaction(engine, async (tx) => {
    const counts: DeleteCounts = { ...EMPTY_COUNTS };
    let pages = 0;
    let parts = 0;
    for (const { slug } of (await tx.query<{ slug: string }>(staleSql, params)).rows) {
      if (await lockOwnedItem(tx, scope, slug) === null) continue;
      if ((await partPages(tx, scope.sourceId, { key: "part_of", value: parentSlug }, [slug]))[0]?.untouched !== true) continue;
      const done = await softDeletePages(tx, [slug], scope.sourceId, counts);
      if (done === 0) continue;
      pages += done;
      parts++;
    }
    if (parts === 0) return none;
    await logIngest(tx, {
      source_type: CONNECTOR_DELETE_SOURCE_TYPE,
      source_id: scope.sourceId,
      source_ref: `part_superseded:${scope.accountRef}:${hash(`slug:${parentSlug}`)}`,
      pages_updated: [],
      summary: JSON.stringify({ reason: "part_superseded", account: scope.accountRef, page: hash(`slug:${parentSlug}`), parts, soft_deleted: { pages, counts } }),
    });
    await fence?.(tx);
    return { parts };
  });
}

// ---------------------------------------------------------------------------
// Mass-delete guard and provider deletions.

const DEFAULT_MASS_MAX = 200;
const DEFAULT_MASS_PCT = 5;
const DEFAULT_MASS_MIN = 10;

function envNumber(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const raw = env[name]?.trim();
  if (raw === undefined || raw === "") return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) throw new Error(`${name} must be a non-negative number`);
  return n;
}

export interface MassDeleteVerdict {
  held: boolean;
  reason: string | null;
}

/**
 * The one mass-delete guard, shared by the sync engine and this module: hold
 * when a run deletes more than MEMRAIN_CONNECTOR_MASS_DELETE_ITEMS items (200),
 * or at least MEMRAIN_CONNECTOR_MASS_DELETE_MIN (10) items that are more than
 * MEMRAIN_CONNECTOR_MASS_DELETE_PCT (5) percent of the account's total. The
 * floor keeps a small account's single deletion from holding every run.
 */
export function massDeleteVerdict(requested: number, total: number, env: NodeJS.ProcessEnv = process.env): MassDeleteVerdict {
  const max = envNumber(env, "MEMRAIN_CONNECTOR_MASS_DELETE_ITEMS", DEFAULT_MASS_MAX);
  const pct = envNumber(env, "MEMRAIN_CONNECTOR_MASS_DELETE_PCT", DEFAULT_MASS_PCT);
  const min = envNumber(env, "MEMRAIN_CONNECTOR_MASS_DELETE_MIN", DEFAULT_MASS_MIN);
  if (requested > max) return { held: true, reason: `run deletes ${requested} items, more than ${max}` };
  if (requested >= min && requested > (total * pct) / 100) {
    return { held: true, reason: `run deletes ${requested} of ${total} items, more than ${pct}%` };
  }
  return { held: false, reason: null };
}

async function accountPageCount(engine: Engine, scope: ConnectorScope): Promise<number> {
  return count(engine, `SELECT count(*)::int AS n FROM pages p WHERE ${ownedPageScope} AND p.deleted_at IS NULL`, [scope.sourceId, scope.accountRef]);
}

export interface ProviderDeletionResult {
  held: boolean;
  reason: string | null;
  deleted: string[];
  refused: string[];
}

export interface UpstreamDeleteResult {
  deleted: boolean;
  refused?: "not_connector_page";
  /** Pages this call soft-deleted: the item's page and its parts. */
  pages: number;
}

const UPSTREAM_DELETE_REASON = "the item was deleted at the provider";

/**
 * Soft-delete `slugs` inside `tx` (the caller locked them), as page_delete
 * leaves a page: `deleted_at` set and a tombstone version, history kept, out of
 * search, its fence facts retired. What synthesis distilled from their documents
 * goes as the documents do (deleteSynthesisDerived), and the atom and concept
 * pages it published in `sourceId` nobody edited are soft-deleted with them
 * (unless `published` is false, for those pages themselves). Adds to
 * `counts`; returns how many of `slugs` were live.
 */
async function softDeletePages(tx: Engine, slugs: readonly string[], sourceId: string, counts: DeleteCounts, published = true): Promise<number> {
  const docIds: string[] = [];
  const concepts: string[] = [];
  let pages = 0;
  for (const slug of slugs) {
    const page = (await tx.query<{ content_hash: string; source_id: string }>(
      // scope: upstream the slug is an owned page or part the caller locked
      `SELECT content_hash, source_id FROM pages WHERE slug = $1 AND deleted_at IS NULL`, [slug],
    )).rows[0];
    if (page === undefined) continue;
    const ids = (await tx.query<{ id: string }>(
      `SELECT id FROM documents WHERE source_path = ANY($1::text[]) AND COALESCE(source_id, 'default') = $2`,
      [[pageSourcePath(slug, page.source_id), pageTruthSourcePath(slug, page.source_id)], page.source_id],
    )).rows.map(r => r.id);
    // The facts written on the page stay, hidden while it is deleted, until the
    // purge retires them; a contradiction row snapshots their text, so it goes.
    const factIds = (await tx.query<{ id: string }>(
      `SELECT f.id::text AS id FROM entity_facts f
        WHERE (f.source_markdown_slug = $1 OR (f.source_markdown_slug IS NULL AND f.source_slug = $1))
          AND COALESCE(f.source_id, 'default') = $2`,
      [slug, page.source_id])).rows.map(r => r.id);
    const chunkIds = (await tx.query<{ id: string }>(
      // scope: upstream document ids come from the source-scoped read above
      `SELECT id FROM chunks WHERE document_id = ANY($1::text[])`, [ids],
    )).rows.map(r => r.id);
    // Its fence facts are marked with the page below, as page_delete marks them.
    // Anything drawn from its chunks under another page's name goes: nothing
    // would hide or retire it once the chunks are gone.
    const dropped = (await tx.query<{ id: string }>(
      `DELETE FROM entity_facts f
        WHERE f.source_chunk_id = ANY($1::text[]) AND f.id::text <> ALL($2::text[])
       RETURNING f.id::text AS id`,
      [chunkIds, factIds])).rows.map(r => r.id);
    counts.facts += dropped.length;
    // The chronicle is derived: its rows for the page, and those drawn from its
    // chunks, go with the documents; a later write of the item writes them again.
    counts.timeline_events += await count(tx,
      // scope: upstream owned slug and its chunk ids; everything drawn from them goes
      `WITH d AS (DELETE FROM timeline_events WHERE slug = $1 OR source_chunk_id = ANY($2::text[]) RETURNING 1)
       SELECT count(*)::int AS n FROM d`,
      [slug, chunkIds]);
    concepts.push(...await deleteSynthesisDerived(tx, ids, [slug], [...new Set([...factIds, ...dropped])], counts));
    await dropHeldTakes(tx, ids);
    counts.documents += await count(tx,
      // scope: upstream document ids come from the source-scoped read above
      `WITH d AS (DELETE FROM documents WHERE id = ANY($1::text[]) RETURNING 1) SELECT count(*)::int AS n FROM d`,
      [ids]);
    counts.facts += (await softDeleteLockedPage(tx, { slug, ...page }, { writtenBy: UPSTREAM_DELETE_WRITER, writtenByPrincipal: null, changeReason: UPSTREAM_DELETE_REASON })).length;
    docIds.push(...ids);
    pages++;
  }
  if (published && pages > 0) {
    const synthesized = await publishedSynthesisPages(tx, sourceId, docIds, concepts, counts);
    counts.atom_pages += await softDeletePages(tx, synthesized.atoms.map(p => p.slug), sourceId, counts, false);
    counts.concept_pages += await softDeletePages(tx, synthesized.concepts.map(p => p.slug), sourceId, counts, false);
  }
  if (counts.documents > 0) await bumpDocumentClock(tx);
  return pages;
}

/**
 * An item deleted at the provider: soft-delete this account's page for it and
 * its parts, whatever anyone wrote on them, in one transaction with a
 * text-free receipt. The page stays restorable with page_restore until the
 * purge hard-deletes it once it has been deleted longer than
 * PAGE_SOFT_DELETE_TTL_HOURS, retiring the facts written on it then. A page
 * that is not this account's connector page is refused untouched. An item that
 * moved names the text its new page took the notes from (`copied`, hash by
 * page): when one of its pages has another by now, nothing is deleted and it throws. `fence` runs
 * last, as in deleteStaleParts.
 */
export async function softDeleteUpstreamPage(
  storage: Storage,
  scope: ConnectorScope,
  item: { slug: string; externalId?: string; copied?: ReadonlyMap<string, string> },
  fence?: (tx: Engine) => Promise<void>,
): Promise<UpstreamDeleteResult> {
  const engine = storage.engine();
  await assertConnectorSource(engine, scope.sourceId);
  return deadlockSafeTransaction(engine, async (tx) => {
    const owned = await lockOwnedItem(tx, scope, item.slug);
    if (owned === null) return { deleted: false, refused: "not_connector_page", pages: 0 };
    if (item.copied !== undefined && [{ slug: item.slug, content_hash: owned.contentHash }, ...owned.parts].some(p => item.copied!.get(p.slug) !== p.content_hash)) {
      throw new OperationError("conflict", "the page changed while its item moved to another one");
    }
    const counts: DeleteCounts = { ...EMPTY_COUNTS };
    const pages = await softDeletePages(tx, [item.slug, ...owned.parts.map(p => p.slug)], scope.sourceId, counts);
    if (pages > 0) {
      await logIngest(tx, {
        source_type: CONNECTOR_DELETE_SOURCE_TYPE,
        source_id: scope.sourceId,
        source_ref: `provider_deleted:${scope.accountRef}:${hash(`slug:${item.slug}`)}`,
        pages_updated: [],
        summary: JSON.stringify({
          reason: "provider_deleted",
          account: scope.accountRef,
          page: hash(`slug:${item.slug}`),
          ...(item.externalId === undefined ? {} : { item: shortHash(`item:${item.externalId}`) }),
          soft_deleted: { pages, counts },
        }),
      });
    }
    await fence?.(tx);
    return { deleted: true, pages };
  });
}

/**
 * Apply one sync run's provider-side deletions: each page in its own
 * transaction. Held whole, deleting nothing, when the guard trips and the
 * owner has not confirmed.
 */
export async function applyProviderDeletions(
  storage: Storage,
  scope: ConnectorScope,
  slugs: readonly string[],
  opts: { confirmed?: boolean; env?: NodeJS.ProcessEnv } = {},
): Promise<ProviderDeletionResult> {
  const engine = storage.engine();
  await assertConnectorSource(engine, scope.sourceId);
  const unique = [...new Set(slugs)];
  const verdict = massDeleteVerdict(unique.length, await accountPageCount(engine, scope), opts.env ?? process.env);
  if (verdict.held && opts.confirmed !== true) return { held: true, reason: verdict.reason, deleted: [], refused: [] };
  const deleted: string[] = [];
  const refused: string[] = [];
  for (const slug of unique) {
    const r = await softDeleteUpstreamPage(storage, scope, { slug });
    (r.deleted ? deleted : refused).push(slug);
  }
  return { held: false, reason: verdict.reason, deleted, refused };
}

// ---------------------------------------------------------------------------
// Retention windows.

export const MIN_ENV_RETENTION_DAYS = 30;

/**
 * Days per kind; null keeps pages while the item exists upstream. A file is
 * kept until it is deleted, trashed or unshared at the provider: its last
 * edit says nothing about whether it still matters. So is a contact.
 */
export const DEFAULT_RETENTION_DAYS: Readonly<Record<ConnectorDataKind, number | null>> = {
  mail: 180,
  chat: 180,
  calendar: 365,
  meeting: 365,
  file: null,
  contact: null,
};

/** The account config key that keeps one Gmail account's mail, and nothing else of it, for its own number of days; 0 keeps it. */
export const GMAIL_RETENTION_DAYS = "gmail_retention_days";

/**
 * How long this one account keeps its items of `kind` (0 keeps them), or null
 * when the brain's setting applies. An account holds one kind of data, so
 * `retention_days` is that kind's; Gmail has a key of its own.
 */
export function accountKeepDays(kind: ConnectorDataKind, config: Readonly<Record<string, unknown>> | undefined): number | null {
  const v = (kind === "mail" ? config?.[GMAIL_RETENTION_DAYS] : undefined) ?? config?.["retention_days"];
  return typeof v === "number" && Number.isInteger(v) && v >= 0 && v <= 100_000 ? v : null;
}

export const accountMailDays = (config: Readonly<Record<string, unknown>> | undefined): number | null => accountKeepDays("mail", config);

/**
 * Days a page of this kind is kept after its last activity: the account's own
 * setting, else MEMRAIN_CONNECTOR_RETENTION_DAYS_<KIND>, else the default.
 * `0` or `off` keeps pages indefinitely (null). A malformed value, or an
 * environment window under MIN_ENV_RETENTION_DAYS, throws.
 */
export function retentionDays(kind: ConnectorDataKind, accountDays?: number | null, env: NodeJS.ProcessEnv = process.env): number | null {
  if (accountDays !== undefined && accountDays !== null) {
    if (!Number.isInteger(accountDays) || accountDays < 0) throw new Error("retention days must be a non-negative integer");
    return accountDays === 0 ? null : accountDays;
  }
  const name = `MEMRAIN_CONNECTOR_RETENTION_DAYS_${kind.toUpperCase()}`;
  const raw = env[name]?.trim().toLowerCase();
  if (raw === undefined || raw === "") return DEFAULT_RETENTION_DAYS[kind];
  if (raw === "off" || raw === "0") return null;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0) throw new Error(`${name} must be a whole number of days, 0 or off`);
  // The sweep hard-deletes, so a window this short is far likelier a typo
  // (1 for 180) than a wish; refusing it fails the run loudly instead.
  if (n < MIN_ENV_RETENTION_DAYS) throw new Error(`${name} must be at least ${MIN_ENV_RETENTION_DAYS} days, 0 or off`);
  return n;
}

export interface RetentionSweepResult {
  deleted: string[];
  /** Pages a person edited: detached from the connector and kept, not deleted. */
  detached: string[];
  /** Pages past the window waiting for the owner, because a sweep was past the mass-delete guard. */
  held: number;
  /** More pages could have gone than this run's limit. */
  more: boolean;
  /** The sync run ended in the middle (RunEnded): what was not deleted by then stays. */
  stopped: boolean;
}

export interface RetentionSweepOptions {
  /** The connector account the scope belongs to; its items carry the holds. */
  accountId: string;
  kinds: readonly ConnectorDataKind[];
  /** The account's own window by kind; missing kinds fall back to the environment. */
  accountDays?: Partial<Record<ConnectorDataKind, number | null>>;
  env?: NodeJS.ProcessEnv;
  now?: () => number;
  limit?: number;
  /** The sync run's fence, checked in the transaction of every write: it throws RunEnded once the run is over. */
  fence?: (tx: Engine) => Promise<void>;
}

type DueState = "fresh" | "orphan" | "upstream" | "held" | "confirmed" | "kept";

/** When the oldest conversation still stored for a mail account was last active (ms); null when none is stored. */
export async function oldestLiveMail(engine: Engine, scope: ConnectorScope): Promise<number | null> {
  const r = await engine.query<{ at: string | null }>(
    `SELECT min(p.compiled_truth->>'last_activity_at') AS at FROM pages p
      WHERE ${ownedPageScope} AND p.compiled_truth->>'kind' = 'mail' AND p.compiled_truth->>'part_of' IS NULL AND p.deleted_at IS NULL`,
    [scope.sourceId, scope.accountRef],
  );
  const at = Date.parse(r.rows[0]?.at ?? "");
  return Number.isNaN(at) ? null : at;
}

/**
 * Hard-delete this account's pages whose last activity is older than their
 * kind's window, at most `limit` per run across every kind. `last_activity_at`
 * is written by the renderers as an ISO-8601 UTC string, so it compares as
 * text.
 *
 * The pages due for the first time go through the mass-delete guard as one
 * run, like upstream deletions. Past it, the guard wins: their items are held
 * (`retention_held`), the account's `mass_delete_held` notice opens, and none
 * of them is deleted until the owner confirms (`retention_confirmed`, deleted
 * by the next sweep whatever their number) or keeps them (`retention_kept`,
 * left alone until the item changes upstream). A page no item maps to (its
 * sync record was forgotten) is held the same way through a stand-in item
 * (holdOrphanRetentionDeletes), so it is never deleted past the guard and
 * never waits without a notice. A held or confirmed item whose page is no
 * longer due, because the window grew, is released.
 *
 * Every write commits under `fence`, so a pause or a disconnect in the middle
 * stops the sweep there, and what went before it is still reported.
 */
export async function sweepRetention(storage: Storage, scope: ConnectorScope, opts: RetentionSweepOptions): Promise<RetentionSweepResult> {
  const engine = storage.engine();
  await assertConnectorSource(engine, scope.sourceId);
  const env = opts.env ?? process.env;
  const limit = opts.limit ?? 500;
  const now = (opts.now ?? Date.now)();
  const due: Array<{ slug: string; state: DueState }> = [];
  for (const kind of opts.kinds) {
    const days = retentionDays(kind, opts.accountDays?.[kind], env);
    if (days === null) continue;
    const cutoff = new Date(now - days * 86_400_000).toISOString();
    const item = (where: string) => `EXISTS (SELECT 1 FROM connector_items i
      WHERE i.account_id = $5 AND i.page_slug = p.slug AND ${where})`;
    // An item held for an upstream deletion belongs to that deletion, not to
    // retention, and so does a page whose items are all gone upstream: one a
    // person restored after its deletion, or kept, stays theirs. A page that
    // only stays because nobody can say whether its item is gone ages as before.
    due.push(...(await engine.query<{ slug: string; state: DueState }>(
      `SELECT p.slug,
              CASE WHEN ${item(`(i.held_reason = '${RETENTION_KEPT}' OR (i.held_reason = '${MASS_DELETE}' AND i.proof_state = '${KEPT}'))`)} THEN 'kept'
                   WHEN ${item(`i.held_reason = '${RETENTION_CONFIRMED}'`)} THEN 'confirmed'
                   WHEN ${item(`i.held_reason = '${RETENTION_HELD}'`)} THEN 'held'
                   WHEN NOT ${item("TRUE")} THEN 'orphan'
                   WHEN ${item("i.deleted_upstream_at IS NULL AND (i.held_reason IS NULL OR NOT (i.held_reason = ANY($6::text[])))")} OR ${item(STAYS_BY_ITSELF)} THEN 'fresh'
                   ELSE 'upstream' END AS state
         FROM pages p
        WHERE ${ownedPageScope} AND p.compiled_truth->>'kind' = $3
          AND p.compiled_truth->>'part_of' IS NULL AND p.deleted_at IS NULL
          AND p.compiled_truth->>'last_activity_at' < $4
        ORDER BY p.compiled_truth->>'last_activity_at', p.slug`,
      [scope.sourceId, scope.accountRef, kind, cutoff, opts.accountId, [...DELETION_STATES]],
    )).rows);
  }
  const slugsIn = (state: DueState) => due.filter(d => d.state === state).map(d => d.slug);
  const fresh = slugsIn("fresh");
  // A page no item maps to (its sync state was forgotten) counts toward the
  // guard like the rest; past it, a stand-in item holds it for the owner.
  const orphans = slugsIn("orphan");
  const toDelete = slugsIn("confirmed");
  let held = slugsIn("held").length;
  const newlyDue = fresh.length + orphans.length;
  const verdict = newlyDue === 0
    ? { held: false, reason: null }
    : massDeleteVerdict(newlyDue, await count(engine,
      `SELECT count(*)::int AS n FROM pages p WHERE ${ownedPageScope} AND p.compiled_truth->>'part_of' IS NULL AND p.deleted_at IS NULL`,
      [scope.sourceId, scope.accountRef]), env);
  if (verdict.held) held += newlyDue;
  else toDelete.push(...fresh, ...orphans);
  const deleted: string[] = [];
  const detached: string[] = [];
  const result = (stopped: boolean): RetentionSweepResult => ({ deleted, detached, held, more: toDelete.length > limit, stopped });
  try {
    await engine.transaction(async (tx) => {
      // Items and notices come after the account's row in the run's lock order, so the fence goes first here.
      await opts.fence?.(tx);
      await releaseRetentionHolds(tx, opts.accountId, due.filter(d => d.state === "held" || d.state === "confirmed").map(d => d.slug));
      if (verdict.held) {
        await holdRetentionDeletes(tx, opts.accountId, fresh);
        await holdOrphanRetentionDeletes(tx, opts.accountId, orphans, new Date(now));
      }
      await refreshHeldNotice(tx, opts.accountId, new Date(now));
    });
    for (const slug of toDelete.slice(0, limit)) {
      const r = await hardDeleteConnectorPage(storage, scope, { slug, reason: "retention" }, opts.fence);
      if (r.deleted) deleted.push(slug);
      else if (r.detached === true) detached.push(slug);
    }
  } catch (e) {
    if (!(e instanceof RunEnded)) throw e;
    return result(true);
  }
  return result(false);
}

// ---------------------------------------------------------------------------
// Disconnect: keep data by default; delete everything only after a preview.

export interface ConnectorDataPreview {
  pages: number;
  chunks: number;
  facts: number;
  timeline_events: number;
  /** Pass back to deleteAllConnectorData to delete exactly this set. */
  plan_hash: string;
}

async function planSlugs(engine: Engine, scope: ConnectorScope): Promise<Array<{ slug: string; content_hash: string; part_of: string | null }>> {
  return (await engine.query<{ slug: string; content_hash: string; part_of: string | null }>(
    `SELECT p.slug, p.content_hash, p.compiled_truth->>'part_of' AS part_of FROM pages p
      WHERE ${ownedPageScope} AND (p.compiled_truth->>'part_of' IS NULL OR ${connectorWrote}) ORDER BY p.slug`,
    [scope.sourceId, scope.accountRef],
  )).rows;
}

function planHash(rows: ReadonlyArray<{ slug: string; content_hash: string }>): string {
  return hash(rows.map(r => `${r.slug}\t${r.content_hash}`).join("\n"));
}

/** What "delete everything from this connector" would remove; counts only. */
export async function previewConnectorData(storage: Storage, scope: ConnectorScope): Promise<ConnectorDataPreview> {
  const engine = storage.engine();
  await assertConnectorSource(engine, scope.sourceId);
  const rows = await planSlugs(engine, scope);
  const slugs = rows.map(r => r.slug);
  const paths = slugs.flatMap(s => [pageSourcePath(s, scope.sourceId), pageTruthSourcePath(s, scope.sourceId)]);
  const chunkIds = (await engine.query<{ id: string }>(
    `SELECT c.id FROM chunks c JOIN documents d ON d.id = c.document_id
      WHERE d.source_path = ANY($1::text[]) AND COALESCE(d.source_id, 'default') = $2`,
    [paths, scope.sourceId],
  )).rows.map(r => r.id);
  return {
    pages: slugs.length,
    chunks: chunkIds.length,
    facts: await count(engine,
      `SELECT count(*)::int AS n FROM entity_facts f
        WHERE ((COALESCE(f.source_markdown_slug, f.source_slug) = ANY($1::text[])) AND COALESCE(f.source_id, 'default') = $2)
           OR f.source_chunk_id = ANY($3::text[])`,
      [slugs, scope.sourceId, chunkIds]),
    timeline_events: await count(engine,
      // scope: upstream slugs and chunk ids come from the source-scoped plan above
      `SELECT count(*)::int AS n FROM timeline_events WHERE slug = ANY($1::text[]) OR source_chunk_id = ANY($2::text[])`,
      [slugs, chunkIds]),
    plan_hash: planHash(rows),
  };
}

/**
 * Delete every page this account's connector wrote, exactly as previewed:
 * refused when the set or any page's content changed since the preview.
 */
export async function deleteAllConnectorData(
  storage: Storage,
  scope: ConnectorScope,
  opts: { expectedPlanHash: string },
): Promise<{ deleted: string[]; changed: string[] }> {
  const engine = storage.engine();
  await assertConnectorSource(engine, scope.sourceId);
  const rows = await planSlugs(engine, scope);
  if (planHash(rows) !== opts.expectedPlanHash) {
    throw new OperationError(
      "conflict",
      `the connector's data changed since the preview (now ${rows.length} page(s))`,
      "Preview again, review the counts, and pass the new plan_hash.",
    );
  }
  // Each page and its parts are pinned to the content the preview saw: one
  // edited after the check above is refused, not deleted, and reported back.
  // A part goes with its page, never on its own.
  const deleted: string[] = [];
  const changed: string[] = [];
  for (const { slug, content_hash: expectedContentHash } of rows.filter(r => r.part_of === null)) {
    const expectedPartHashes = new Map(rows.filter(r => r.part_of === slug).map(r => [r.slug, r.content_hash]));
    const r = await hardDeleteConnectorPage(storage, scope, { slug, reason: "disconnect", expectedContentHash, expectedPartHashes });
    if (r.deleted) deleted.push(slug);
    else if (r.refused === "changed") changed.push(slug);
  }
  return { deleted, changed };
}
