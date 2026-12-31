/**
 * Owner-only sources. A source marked owner_only (migrations 181, 193) is read
 * only by the trusted local operator and by a credential bound to the brain
 * owner (core/caller-access.ts), whether the brain serves one person or
 * several. Every other remote caller (an unbound key, the public ingress,
 * another member) gets what a source that does not exist gets: dispatch drops it
 * from the caller's read scope, so every source-scoped read path (pages,
 * documents, chunks, facts and timeline rows stored there, takes and atoms
 * whose origin is there, chronicle events written there) closes at once.
 *
 * What was derived from such a source and stored elsewhere follows its
 * lineage: a fact on a person page in a shared source, an attendee's timeline
 * row, a concept page built from its atoms. Those rows record their origin
 * sources in derived_origins (insert triggers, and `memrain sources provenance`
 * for rows written before 181; until it has been applied, rows derived before
 * then stay open and doctor `owner-only-sources` says so), and the remote read
 * paths test them with ownerOnlyLineageSql. On a brain with no owner-only
 * source, the test is one InitPlan that reads false.
 */
import type { Engine } from "./engine/interface.ts";
import { accountRef, refScope } from "./connectors/model.ts";
import { PRIVATE_CHAT_SERVICES, privateChatsName } from "./connectors/private-chats.ts";
import { assertSqlAlias } from "./quarantine.ts";
import { slugifyTitle } from "./synthesis/slugify-title.ts";
import type { BrainAccess } from "./caller-access.ts";
import { currentFolderAccess, currentIsolation, lineageClosedPageSlugs, privateOrigin, rowPagesSql } from "./member-isolation.ts";

export type DerivedRowKind = "fact" | "timeline" | "take" | "atom" | "page";

/** Set once `memrain sources provenance --apply` has recorded the origins of rows written before migration 181. */
export const PROVENANCE_BACKFILLED_KEY = "access.provenance_backfilled_at";

export async function provenanceBackfilled(engine: Pick<Engine, "query">): Promise<boolean> {
  const r = await engine.query<{ ok: boolean }>(`SELECT EXISTS (SELECT 1 FROM config WHERE key = $1) AS ok`, [PROVENANCE_BACKFILLED_KEY]);
  return r.rows[0]?.ok === true;
}

/**
 * ` NOT (owner-only lineage)` for one derived row: true unless the brain
 * holds (or held) an owner-only source and the row came from it.
 * `idExpr` is an `alias.column` literal from code, never caller input.
 */
export function ownerOnlyLineageSql(kind: DerivedRowKind, idExpr: string): string {
  for (const part of idExpr.split(".")) assertSqlAlias(part);
  return `NOT ((SELECT memrain_owner_only_active()) AND memrain_owner_only_row('${kind}', (${idExpr})::text))`;
}

/** The read scope a non-owner remote caller gets: its grant without the owner-only sources. */
export function narrowOwnerOnlyScope(
  granted: string[] | undefined,
  brain: BrainAccess | null,
  remote: boolean,
): string[] | undefined {
  if (!remote || brain === null || brain.ownerOnlySources.length === 0) return granted;
  const closed = new Set(brain.ownerOnlySources);
  return (granted ?? brain.allSources).filter((id) => !closed.has(id));
}

/**
 * Drops search hits on pages derived from an owner-only source, for a
 * non-owner remote read. A hit names its page by mirror path: `page://<slug>`
 * in the default source, else `page://<source>/<slug>`; both readings are tested.
 */
export async function fenceOwnerOnlyHits<T>(engine: Pick<Engine, "query">, hits: T[], remote: boolean): Promise<T[]> {
  if (hits.length === 0 || (!remote && currentIsolation() === null && currentFolderAccess() === null)) return hits;
  const candidates = (hit: T): string[] => {
    const path = (hit as unknown as Record<string, unknown>)["sourcePath"];
    const m = typeof path === "string" ? /^page(?:-truth)?:\/\/(.+)$/.exec(path) : null;
    if (!m) return [];
    const rest = m[1]!;
    const cut = rest.indexOf("/");
    return cut > 0 ? [rest, rest.slice(cut + 1)] : [rest];
  };
  const closed = await closedPageSlugs(engine, hits.flatMap(candidates), remote);
  if (closed.size === 0) return hits;
  return hits.filter((h) => !candidates(h).some((slug) => closed.has(slug)));
}

/**
 * Of these page slugs, the ones this caller may not see: by owner-only
 * lineage for a non-owner remote caller, and on a team brain by member
 * lineage for every caller but the operator (core/member-isolation.ts).
 */
export async function closedPageSlugs(engine: Pick<Engine, "query">, slugs: readonly string[], remote: boolean): Promise<Set<string>> {
  const closed = remote ? await ownerOnlyPageSlugs(engine, slugs) : new Set<string>();
  for (const slug of await lineageClosedPageSlugs(engine, slugs)) closed.add(slug);
  return closed;
}

/**
 * Whether the source is owner-only: read by the owner and the local operator
 * alone, whatever any credential or group grants. Asked before a connect
 * writes into a source; `lock` takes the row lock lockSourceRow takes, so it
 * cannot be switched off or shared while a grant lands in it.
 */
export async function ownerOnlySource(engine: Pick<Engine, "query">, sourceId: string, lock = false): Promise<boolean> {
  // scope: operator-only whether a source is owner-only, never what it holds
  const r = await engine.query<{ owner_only: boolean }>(`SELECT owner_only FROM sources WHERE id = $1${lock ? " FOR UPDATE" : ""}`, [sourceId]);
  return r.rows[0]?.owner_only === true;
}

/** The setting naming the source pages about people are saved in (core/synthesis/people.ts). */
export const PEOPLE_SOURCE_KEY = "MEMRAIN_PEOPLE_SYNTH_SOURCE";

/** The live owner-only sources. `only` asks about one source; `lock` as in ownerOnlySource. */
export async function ownersPrivateSources(engine: Pick<Engine, "query">, only?: string, lock = false): Promise<string[]> {
  // scope: operator-only which sources are owner-only, never what they hold
  const r = await engine.query<{ id: string }>(
    `SELECT id FROM sources WHERE owner_only AND archived IS NOT TRUE AND ($1::text IS NULL OR id = $1) ORDER BY id${lock ? " FOR UPDATE" : ""}`, [only ?? null]);
  return r.rows.map((s) => s.id);
}

/** Why pages about people cannot be saved in this source and what to do, or null. `lock` as in ownerOnlySource. */
export async function peopleSourceProblem(engine: Pick<Engine, "query">, sourceId: string, lock = false): Promise<string | null> {
  const id = sourceId.trim();
  if (id === "" || (await ownersPrivateSources(engine, id, lock)).length > 0) return null;
  // scope: operator-only why the operator's own choice of a source does not work, never what it holds
  const row = (await engine.query<{ archived: boolean }>(`SELECT archived IS TRUE AS archived FROM sources WHERE id = $1`, [id])).rows[0];
  if (row === undefined) return `there is no source "${id}": choose another one`;
  if (row.archived) return `the source "${id}" is archived: choose another one`;
  return `the source "${id}" is not marked "Only the owner": mark it under Rules, or choose another one`;
}

/** Why `value` cannot be stored for a setting that names a source, or null. Every other key passes. */
export async function sourceSettingProblem(engine: Pick<Engine, "query">, key: string, value: string, lock = false): Promise<string | null> {
  const problem = key === PEOPLE_SOURCE_KEY ? await peopleSourceProblem(engine, value, lock) : null;
  return problem === null ? null : `${key}: ${problem}`;
}

/** Of these page slugs, the ones a non-owner remote caller may not see by lineage. */
export async function ownerOnlyPageSlugs(engine: Pick<Engine, "query">, slugs: readonly string[]): Promise<Set<string>> {
  const unique = [...new Set(slugs.filter((s) => typeof s === "string" && s.length > 0))];
  if (unique.length === 0) return new Set();
  const r = await engine.query<{ slug: string }>(
    // scope: operator-only lineage test over slugs the caller's read already returned
    `SELECT s.slug FROM unnest($1::text[]) AS s(slug)
      WHERE (SELECT memrain_owner_only_active()) AND memrain_owner_only_row('page', s.slug)`,
    [unique],
  );
  return new Set(r.rows.map((x) => x.slug));
}

/**
 * Why the source must stay owner-only and unshared, or null when nothing holds
 * it: an account of the owner's own that reads their private chats (their Slack,
 * their Teams chats) syncs into it, or pages it read are still there. The pages
 * are asked for by the account they name, so one whose sync state is gone (a
 * delete that stopped part-way) or that retention left to the owner counts.
 */
export async function ownChatsHold(engine: Pick<Engine, "query">, sourceId: string): Promise<string | null> {
  const accounts = (await engine.query<{ provider: string; account_label: string; services: string[]; status: string; config: Record<string, unknown> }>(
    // scope: operator-only which accounts of the owner's own read private chats into the source, never what they hold
    `SELECT a.provider, a.account_label, a.services, a.status, a.config FROM connector_accounts a
      WHERE a.source_id = $1 AND a.services && $2::text[]`,
    [sourceId, PRIVATE_CHAT_SERVICES],
  )).rows;
  const live = accounts.find((a) => a.status !== "revoked");
  if (live) return `source "${sourceId}" holds the owner's own ${privateChatsName(live.services)}, which reads their direct messages: disconnect that account and erase what it read (Delete its data…) first`;
  const byRef = new Map(accounts.map((a) => [accountRef(a.account_label, a.provider, refScope(a.config)), a]));
  if (byRef.size === 0) return null;
  const left = (await engine.query<{ ref: string }>(
    // scope: operator-only whether a page those accounts wrote is still in the source, never the content
    `SELECT p.compiled_truth->>'account' AS ref FROM pages p
      WHERE p.source_id = $1 AND p.deleted_at IS NULL AND p.compiled_truth->>'account' = ANY($2::text[]) LIMIT 1`,
    [sourceId, [...byRef.keys()]],
  )).rows[0];
  if (left === undefined) return null;
  return `source "${sourceId}" still holds what the owner's own ${privateChatsName(byRef.get(left.ref)!.services)} read, their direct messages included: erase it (Delete its data… on the account, and any page of it you edited) first`;
}

/**
 * Lock the source row until the transaction ends. Turning owner-only off,
 * giving the source to a group and a connect of the owner's own chats landing on it
 * all take it, so none of them acts on what another is about to change.
 */
export async function lockSourceRow(tx: Pick<Engine, "query">, sourceId: string): Promise<void> {
  // scope: operator-only locks one source row for a settings change, reads nothing
  await tx.query(`SELECT id FROM sources WHERE id = $1 FOR UPDATE`, [sourceId]);
}

export const ALWAYS_OWNER_ONLY_KIND = "contacts";
/** Why owner-only cannot be turned off for the source whoever asks, or null: the database keeps an address book closed (migration 234). */
export async function alwaysOwnerOnly(engine: Pick<Engine, "query">, sourceId: string): Promise<string | null> {
  // scope: operator-only the kind of one source, never what it holds
  const r = await engine.query<{ kind: string }>(`SELECT kind FROM sources WHERE id = $1`, [sourceId]);
  return r.rows[0]?.kind === ALWAYS_OWNER_ONLY_KIND ? `source "${sourceId}" is an address book: only the owner ever reads it, so "Only the owner" stays on` : null;
}

export async function setSourceOwnerOnly(engine: Pick<Engine, "transaction">, sourceId: string, on: boolean): Promise<{ source_id: string; owner_only: boolean }> {
  return engine.transaction(async (tx) => {
    // Either way, under the lock a group share and a connect of the owner's own chats take, so neither acts on the old setting.
    await lockSourceRow(tx, sourceId);
    if (!on) {
      const always = await alwaysOwnerOnly(tx, sourceId);
      if (always !== null) throw new Error(always);
      const held = await ownChatsHold(tx, sourceId);
      if (held !== null) throw new Error(`${held}; it stays owner-only until then`);
    }
    const r = await tx.query<{ id: string; owner_only: boolean }>(
      `UPDATE sources SET owner_only = $2 WHERE id = $1 RETURNING id, owner_only`,
      [sourceId, on],
    );
    if (!r.rows[0]) throw new Error(`unknown source "${sourceId}"`);
    if (r.rows[0].owner_only !== on) throw new Error(`source "${sourceId}" kept owner-only ${on ? "off" : "on"}; nothing was changed`);
    return { source_id: r.rows[0].id, owner_only: on };
  });
}

/** Records the origins of a concept page: those of the pages and documents the atoms it was built from restate. */
export async function recordConceptPageOrigins(engine: Pick<Engine, "query">, conceptSlug: string, pageSlug = `concepts/${slugifyTitle(conceptSlug)}`): Promise<number> {
  const r = await engine.query<{ refs: string[] | null; own: string | null }>(
    // scope: operator-only records lineage metadata for a concept the synthesis cycle wrote
    `SELECT (SELECT array_agg(DISTINCT a.source_ref) FROM synth_concept_atoms ca JOIN synth_atoms a ON a.id = ca.atom_id WHERE ca.concept_slug = $1) AS refs,
            (SELECT p.source_id FROM pages p WHERE p.slug = $2) AS own`,
    [conceptSlug, pageSlug],
  );
  return recordDerivationOrigins(engine, "page", pageSlug, r.rows[0]?.own ?? null, { pages: r.rows[0]?.refs ?? [], takes: [], facts: [], events: [] });
}

/** What a derivation placed in the model's context (core/trust-derived.ts DerivationEvidence). */
export interface DerivationInputs {
  pages: readonly string[];
  takes: readonly string[];
  facts: readonly number[];
  events: readonly number[];
}

/**
 * Records the origins of a row a model wrote from many inputs (a think
 * synthesis page or take): the source of every input, and every origin an
 * input already carries, so a fact drawn from an owner-only mailbox keeps the
 * answer built on it closed too. `ownSource` is the row's own source, which
 * is not an origin; null for a take, which has none.
 *
 * An input a caller bound to no member could not read leaves a private origin
 * (core/member-isolation.ts): the inputs may be deleted, re-created or shared
 * later, the record stays. So does a fact, take or timeline row gone since it
 * was read, whose visibility can no longer be told.
 */
export async function recordDerivationOrigins(
  engine: Pick<Engine, "query">,
  kind: "page" | "take",
  rowId: string,
  ownSource: string | null,
  inputs: DerivationInputs,
): Promise<number> {
  if (inputs.pages.length + inputs.takes.length + inputs.facts.length + inputs.events.length === 0) return 0;
  const r = await engine.query<{ n: number }>(
    // scope: operator-only records lineage metadata for a row the caller just derived from inputs it already read
    `WITH refs(ref, page) AS (SELECT s, c FROM unnest($4::text[]) AS s LEFT JOIN LATERAL memrain_ref_pages(s) AS c ON true),
     row_pages(slug) AS (${rowPagesSql("fact", "drow.id = ANY($5::text[]::bigint[])")}
       UNION ${rowPagesSql("timeline", "drow.id = ANY($6::text[]::bigint[])")}
       UNION ${rowPagesSql("take", "drow.take_key = ANY($7::text[])")}),
     o(src) AS (
       SELECT memrain_ref_source(s) FROM unnest($4::text[]) AS s
       -- a ref spelled as a source/slug, a page:// path or a document path names its page or document too
       UNION SELECT p.source_id FROM refs JOIN pages p ON p.slug = refs.page
       UNION SELECT d.source_id FROM refs JOIN documents d ON d.source_path = refs.ref
       UNION SELECT d.origin_source_id FROM derived_origins d WHERE d.row_kind = 'page' AND d.row_id = ANY($4::text[])
       UNION SELECT d.origin_source_id FROM refs JOIN derived_origins d ON d.row_kind = 'page' AND d.row_id = refs.page
       UNION SELECT f.source_id FROM entity_facts f WHERE f.id = ANY($5::text[]::bigint[])
       UNION SELECT d.origin_source_id FROM derived_origins d WHERE d.row_kind = 'fact' AND d.row_id = ANY($5::text[])
       UNION SELECT e.source_id FROM timeline_events e WHERE e.id = ANY($6::text[]::bigint[])
       UNION SELECT d.origin_source_id FROM derived_origins d WHERE d.row_kind = 'timeline' AND d.row_id = ANY($6::text[])
       UNION SELECT memrain_ref_source(t.source_ref) FROM synth_takes t WHERE t.take_key = ANY($7::text[])
       UNION SELECT d.origin_source_id FROM synth_takes t JOIN derived_origins d ON d.row_kind = 'take' AND d.row_id = t.id::text
              WHERE t.take_key = ANY($7::text[])
       UNION SELECT d.origin_source_id FROM row_pages rp JOIN derived_origins d ON d.row_kind = 'page' AND d.row_id = rp.slug
       UNION SELECT $8::text || f.source_id FROM entity_facts f WHERE f.id = ANY($5::text[]::bigint[]) AND f.visibility <> 'world'
       UNION SELECT $8::text FROM synth_takes t WHERE t.take_key = ANY($7::text[]) AND t.holder <> 'world'
       UNION SELECT $8::text FROM pages p WHERE (p.slug LIKE 'life/diary/%' OR lower(btrim(p.type)) IN ('diary', 'journal'))
              AND p.slug IN (SELECT page FROM refs UNION SELECT slug FROM row_pages
                             UNION SELECT f.entity_slug FROM entity_facts f WHERE f.id = ANY($5::text[]::bigint[])
                             UNION SELECT e.slug FROM timeline_events e WHERE e.id = ANY($6::text[]::bigint[]))
       UNION SELECT $8::text || COALESCE($3::text, '')
              WHERE EXISTS (SELECT 1 FROM unnest($5::text[]::bigint[]) AS x(id) WHERE NOT EXISTS (SELECT 1 FROM entity_facts f WHERE f.id = x.id))
                 OR EXISTS (SELECT 1 FROM unnest($6::text[]::bigint[]) AS x(id) WHERE NOT EXISTS (SELECT 1 FROM timeline_events e WHERE e.id = x.id))
                 OR EXISTS (SELECT 1 FROM unnest($7::text[]) AS x(key) WHERE NOT EXISTS (SELECT 1 FROM synth_takes t WHERE t.take_key = x.key))),
     ins AS (
       INSERT INTO derived_origins (row_kind, row_id, origin_source_id)
       SELECT DISTINCT $1::text, $2::text, o.src FROM o
        WHERE o.src IS NOT NULL AND o.src IS DISTINCT FROM $3::text
       ON CONFLICT DO NOTHING RETURNING 1)
     SELECT count(*)::int AS n FROM ins`,
    [kind, rowId, ownSource, [...inputs.pages], inputs.facts.map(String), inputs.events.map(String), [...inputs.takes], privateOrigin()],
  );
  return Number(r.rows[0]?.n ?? 0);
}

/**
 * Set once pages and takes stored before private origins existed have theirs:
 * the first by their own inputs, the second by what those were built from.
 * Without either one, the next start marks them again.
 */
const PRIVATE_ORIGINS_KEYS = ["access.private_origins_at", "access.private_origins_followed_at"];

/** The inputs each stored page and take recorded, cited, or got from the chat answer it was saved from: `ref` a page address, `path` any spelling of one. */
const RECORDED_INPUTS = `input(row_kind, row_id, kind, ref) AS (
       SELECT o.row_kind, o.row_id, o.ref_kind, o.ref_id FROM derived_origin_refs o WHERE o.ref_kind <> 'none'
       UNION SELECT 'page', s.synthesis_slug, CASE s.kind WHEN 'page' THEN 'path' ELSE 'take' END, s.ref FROM synthesis_evidence s
       UNION SELECT 'page', m.saved_slug, k.kind, k.ref FROM chat_messages m JOIN chat_answer_evidence a ON a.message_id = m.id
        CROSS JOIN LATERAL (SELECT 'path', unnest(a.pages) UNION ALL SELECT 'take', unnest(a.takes)
          UNION ALL SELECT 'fact', unnest(a.facts)::text UNION ALL SELECT 'timeline', unnest(a.events)::text) AS k(kind, ref)
        WHERE m.saved_slug IS NOT NULL
       UNION SELECT 'take', t.id::text, 'path', t.source_ref FROM synth_takes t),
     num AS (SELECT row_kind, row_id, kind, CASE WHEN ref ~ '^[0-9]{1,18}$' THEN ref::bigint END AS id FROM input WHERE kind IN ('fact', 'timeline'))`;

/**
 * The private origins of pages and takes stored before recordDerivationOrigins
 * did, from those inputs: a private fact, a take of another holder than
 * "world", a diary address, whose page may be gone, and a fact, timeline row
 * or take that is gone, whose reach can no longer be told.
 */
// scope: operator-only lineage metadata from recorded inputs, reads no content
const LEGACY_PRIVATE_ORIGINS = `WITH ${RECORDED_INPUTS}
     SELECT n.row_kind, n.row_id, $1::text || COALESCE(f.source_id, p.source_id, '') AS origin_source_id
       FROM num n LEFT JOIN entity_facts f ON n.kind = 'fact' AND f.id = n.id
       LEFT JOIN timeline_events e ON n.kind = 'timeline' AND e.id = n.id
       LEFT JOIN pages p ON n.row_kind = 'page' AND p.slug = n.row_id
      WHERE (f.id IS NULL AND e.id IS NULL) OR f.visibility <> 'world'
     UNION SELECT i.row_kind, i.row_id, $1::text
       FROM input i LEFT JOIN synth_takes t ON t.take_key = i.ref
      WHERE i.kind = 'take' AND t.holder IS DISTINCT FROM 'world'
     UNION SELECT i.row_kind, i.row_id, $1::text FROM input i WHERE i.kind IN ('ref', 'path') AND i.ref ~* '(^|/)life/diary/'`;

/** The rows each input stands for: itself where it can carry an origin of its own, and the page behind it. */
// scope: operator-only lineage metadata from recorded inputs, reads no content
const INPUT_ROWS = `WITH ${RECORDED_INPUTS}
     SELECT row_kind, row_id, 'page' AS in_kind, ref AS in_id FROM input WHERE kind = 'ref'
     UNION SELECT i.row_kind, i.row_id, 'page', c FROM input i CROSS JOIN LATERAL memrain_ref_pages(i.ref) AS c WHERE i.kind = 'path'
     UNION SELECT i.row_kind, i.row_id, 'take', t.id::text FROM input i JOIN synth_takes t ON t.take_key = i.ref WHERE i.kind = 'take'
     UNION SELECT n.row_kind, n.row_id, n.kind, n.id::text FROM num n WHERE n.id IS NOT NULL
     UNION SELECT n.row_kind, n.row_id, 'page', x.slug FROM num n CROSS JOIN LATERAL (${rowPagesSql("fact", "drow.id = n.id")}) AS x(slug) WHERE n.kind = 'fact'
     UNION SELECT n.row_kind, n.row_id, 'page', x.slug FROM num n CROSS JOIN LATERAL (${rowPagesSql("timeline", "drow.id = n.id")}) AS x(slug) WHERE n.kind = 'timeline'`;

interface OriginRow { row_kind: string; row_id: string; origin_source_id: string }

/**
 * The private origins still to be recorded: those above, and in turn those of
 * every page and take built from a row that has one, or from a diary page. An
 * input is known by its address, not its version, so in doubt a page is closed.
 */
async function missingPrivateOrigins(engine: Engine): Promise<OriginRow[]> {
  const legacy = (await engine.query<OriginRow>(LEGACY_PRIVATE_ORIGINS, [privateOrigin()])).rows;
  const stored = (await engine.query<OriginRow>(
    // scope: operator-only lineage metadata, reads no content
    `SELECT row_kind, row_id, origin_source_id FROM derived_origins WHERE starts_with(origin_source_id, $1::text)`, [privateOrigin()])).rows;
  const diary = (await engine.query<OriginRow>(
    // scope: operator-only the addresses of diary pages, reads no content
    `SELECT 'page' AS row_kind, slug AS row_id, $1::text AS origin_source_id FROM pages WHERE slug LIKE 'life/diary/%' OR lower(btrim(type)) IN ('diary', 'journal')`, [privateOrigin()])).rows;
  if (legacy.length + stored.length + diary.length === 0) return [];
  const key = (...parts: string[]) => JSON.stringify(parts);
  const built = new Map<string, { row_kind: string; row_id: string }[]>();
  for (const e of (await engine.query<{ row_kind: string; row_id: string; in_kind: string; in_id: string }>(INPUT_ROWS)).rows) {
    const from = key(e.in_kind, e.in_id);
    const rows = built.get(from);
    if (rows) rows.push(e); else built.set(from, [e]);
  }
  const seen = new Set([...stored, ...diary].map((o) => key(o.row_kind, o.row_id, o.origin_source_id)));
  const missing: OriginRow[] = [];
  const queue: OriginRow[] = [...stored, ...diary];
  const add = (o: OriginRow) => {
    const k = key(o.row_kind, o.row_id, o.origin_source_id);
    if (seen.has(k)) return;
    seen.add(k);
    missing.push(o);
    queue.push(o);
  };
  for (const o of legacy) add(o);
  for (let next = queue.pop(); next !== undefined; next = queue.pop()) {
    for (const row of built.get(key(next.row_kind, next.row_id)) ?? []) add({ row_kind: row.row_kind, row_id: row.row_id, origin_source_id: next.origin_source_id });
  }
  return missing;
}

const privateOriginsRecorded = async (engine: Engine): Promise<boolean> =>
  (await engine.query(`SELECT 1 FROM config WHERE key = ANY($1::text[])`, [PRIVATE_ORIGINS_KEYS])).rows.length === PRIVATE_ORIGINS_KEYS.length;

/** Records them, once per brain. */
export async function backfillPrivateOrigins(engine: Engine): Promise<void> {
  if (await privateOriginsRecorded(engine)) return;
  await engine.transaction(async (tx) => {
    const rows = await missingPrivateOrigins(tx);
    await tx.query(
      `INSERT INTO derived_origins (row_kind, row_id, origin_source_id)
       SELECT * FROM unnest($1::text[], $2::text[], $3::text[]) ON CONFLICT DO NOTHING`,
      [rows.map((o) => o.row_kind), rows.map((o) => o.row_id), rows.map((o) => o.origin_source_id)]);
    await tx.query(`INSERT INTO config (key, value, updated_at) SELECT k, now()::text, now() FROM unnest($1::text[]) AS k ON CONFLICT (key) DO NOTHING`, [PRIVATE_ORIGINS_KEYS]);
  });
}

/** Whether a start that may write nothing left a page unmarked that a normal one would close. */
export async function privateOriginsPending(engine: Engine): Promise<boolean> {
  return !(await privateOriginsRecorded(engine)) && (await missingPrivateOrigins(engine)).length > 0;
}

/** One kind's backfill numbers. */
export interface ProvenanceKindReport {
  /** Rows with no recorded origin yet whose origin resolves to another source. */
  missing: number;
  /** Of those, rows whose origin is an owner-only source today. */
  owner_only: number;
  /** Origin rows written (0 on a dry run). */
  recorded: number;
}

export interface ProvenanceReport {
  dry_run: boolean;
  kinds: Record<DerivedRowKind, ProvenanceKindReport>;
  /**
   * Raw payloads with no recorded origin (migration 199): `missing` of them,
   * `recordable` whose page has only ever lived in one source, `recorded`
   * on an apply. The rest stay readable by the operator CLI alone.
   */
  raw_data: { missing: number; recordable: number; recorded: number };
}

// scope: operator-only the backfill reads every raw payload with no recorded origin
const RAW_UNAMBIGUOUS = `WITH missing AS (
    SELECT r.id, r.slug FROM raw_data r WHERE NOT EXISTS (SELECT 1 FROM raw_data_origins o WHERE o.raw_data_id = r.id)),
  seen AS (
    SELECT m.id, s.src FROM missing m
      CROSS JOIN LATERAL (SELECT p.source_id AS src FROM pages p WHERE p.slug = m.slug
                          UNION SELECT v.source_id FROM page_versions v WHERE v.slug = m.slug) s),
  one AS (SELECT id, min(src) AS src FROM seen GROUP BY id HAVING count(DISTINCT src) = 1)`;

/** Records the origin of raw payloads whose page has only ever lived in one source. */
async function rawDataProvenance(engine: Engine, apply: boolean): Promise<ProvenanceReport["raw_data"]> {
  const counted = await engine.query<{ missing: number; recordable: number }>(
    `${RAW_UNAMBIGUOUS} SELECT (SELECT count(*) FROM missing)::int AS missing, (SELECT count(*) FROM one)::int AS recordable`,
  );
  let recorded = 0;
  if (apply) {
    const ins = await engine.query<{ n: number }>(
      `${RAW_UNAMBIGUOUS}, ins AS (INSERT INTO raw_data_origins (raw_data_id, source_id) SELECT id, src FROM one
                                  ON CONFLICT DO NOTHING RETURNING 1)
       SELECT count(*)::int AS n FROM ins`,
    );
    recorded = Number(ins.rows[0]?.n ?? 0);
  }
  return { missing: Number(counted.rows[0]?.missing ?? 0), recordable: Number(counted.rows[0]?.recordable ?? 0), recorded };
}

// scope: operator-only the provenance backfill reads every derived row on the brain host
const KIND_SQL: Record<Exclude<DerivedRowKind, "page">, string> = {
  fact: `SELECT 'fact'::text AS kind, t.id::text AS id, t.source_id AS own,
                ARRAY[memrain_ref_source(t.source_slug), memrain_ref_source(t.source_markdown_slug), memrain_chunk_source(t.source_chunk_id)] AS origins
           FROM entity_facts t WHERE NOT EXISTS (SELECT 1 FROM derived_origins d WHERE d.row_kind = 'fact' AND d.row_id = t.id::text)`,
  // scope: operator-only the provenance backfill reads every derived row on the brain host
  timeline: `SELECT 'timeline'::text, t.id::text, t.source_id, ARRAY[memrain_chunk_source(t.source_chunk_id)]
               FROM timeline_events t WHERE NOT EXISTS (SELECT 1 FROM derived_origins d WHERE d.row_kind = 'timeline' AND d.row_id = t.id::text)`,
  take: `SELECT 'take'::text, t.id::text, NULL::text, ARRAY[memrain_ref_source(t.source_ref)]
           FROM synth_takes t WHERE NOT EXISTS (SELECT 1 FROM derived_origins d WHERE d.row_kind = 'take' AND d.row_id = t.id::text)`,
  atom: `SELECT 'atom'::text, t.id::text, NULL::text, ARRAY[memrain_ref_source(t.source_ref)]
           FROM synth_atoms t WHERE NOT EXISTS (SELECT 1 FROM derived_origins d WHERE d.row_kind = 'atom' AND d.row_id = t.id::text)`,
};

/**
 * Records the origins of derived rows written before migration 181. Metadata
 * only: it adds derived_origins rows and changes nothing else. A dry run
 * counts what an apply would record. Safe to repeat: a row already recorded is
 * skipped.
 */
export async function provenanceBackfill(engine: Engine, opts: { apply: boolean }): Promise<ProvenanceReport> {
  const kinds = {} as Record<DerivedRowKind, ProvenanceKindReport>;
  for (const [kind, sql] of Object.entries(KIND_SQL) as Array<[Exclude<DerivedRowKind, "page">, string]>) {
    const pending = `WITH src(kind, id, own, origins) AS (${sql}),
      flat AS (SELECT DISTINCT s.kind, s.id, o FROM src s CROSS JOIN LATERAL unnest(s.origins) AS o
                WHERE o IS NOT NULL AND o IS DISTINCT FROM s.own)`;
    const counted = await engine.query<{ missing: number; owner_only: number }>(
      `${pending}
       SELECT count(DISTINCT id)::int AS missing,
              count(DISTINCT id) FILTER (WHERE EXISTS (SELECT 1 FROM sources so WHERE so.id = flat.o AND so.owner_only))::int AS owner_only
         FROM flat`,
    );
    let recorded = 0;
    if (opts.apply) {
      const ins = await engine.query<{ n: number }>(
        `${pending},
         ins AS (INSERT INTO derived_origins (row_kind, row_id, origin_source_id)
                 SELECT kind, id, o FROM flat ON CONFLICT DO NOTHING RETURNING 1)
         SELECT count(*)::int AS n FROM ins`,
      );
      recorded = Number(ins.rows[0]?.n ?? 0);
      if (kind === "fact") {
        // A consolidated take restates its members, so it inherits their origins.
        const takes = await engine.query<{ n: number }>(
          // scope: operator-only the provenance backfill reads every derived row on the brain host
          `WITH ins AS (
             INSERT INTO derived_origins (row_kind, row_id, origin_source_id)
             SELECT DISTINCT 'fact', m.consolidated_into::text, d.origin_source_id
               FROM entity_facts m JOIN derived_origins d ON d.row_kind = 'fact' AND d.row_id = m.id::text
              WHERE m.consolidated_into IS NOT NULL
             ON CONFLICT DO NOTHING RETURNING 1)
           SELECT count(*)::int AS n FROM ins`,
        );
        recorded += Number(takes.rows[0]?.n ?? 0);
      }
    }
    kinds[kind] = { missing: Number(counted.rows[0]?.missing ?? 0), owner_only: Number(counted.rows[0]?.owner_only ?? 0), recorded };
  }
  const concepts = await engine.query<{ concept_slug: string }>(`SELECT concept_slug FROM synth_concepts ORDER BY concept_slug`);
  const page: ProvenanceKindReport = { missing: 0, owner_only: 0, recorded: 0 };
  for (const { concept_slug } of concepts.rows) {
    const pageSlug = `concepts/${slugifyTitle(concept_slug)}`;
    const r = await engine.query<{ missing: number; owner_only: number }>(
      // scope: operator-only the provenance backfill counts concept lineage on the brain host
      `SELECT count(*)::int AS missing, count(*) FILTER (WHERE so.owner_only)::int AS owner_only
         FROM (SELECT DISTINCT memrain_ref_source(a.source_ref) AS src
                 FROM synth_concept_atoms ca JOIN synth_atoms a ON a.id = ca.atom_id WHERE ca.concept_slug = $1) o
         LEFT JOIN sources so ON so.id = o.src
        WHERE o.src IS NOT NULL
          AND o.src IS DISTINCT FROM (SELECT p.source_id FROM pages p WHERE p.slug = $2)
          AND NOT EXISTS (SELECT 1 FROM derived_origins d WHERE d.row_kind = 'page' AND d.row_id = $2 AND d.origin_source_id = o.src)`,
      [concept_slug, pageSlug],
    );
    if (Number(r.rows[0]?.missing ?? 0) > 0) {
      page.missing += 1;
      if (Number(r.rows[0]?.owner_only ?? 0) > 0) page.owner_only += 1;
      if (opts.apply) page.recorded += await recordConceptPageOrigins(engine, concept_slug, pageSlug);
    }
  }
  kinds.page = page;
  const rawData = await rawDataProvenance(engine, opts.apply);
  if (opts.apply) {
    await engine.query(
      `INSERT INTO config (key, value, updated_at) VALUES ($1, now()::text, now())
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
      [PROVENANCE_BACKFILLED_KEY],
    );
  }
  return { dry_run: !opts.apply, kinds, raw_data: rawData };
}
