/**
 * The record of a page merge (migration 236) and its undo.
 *
 * entity-merge.ts reads every row a merge can touch, in the merge's own
 * transaction, once before it changes anything and once after: the facts,
 * links, timeline rows, tags, declared aliases, fact withdrawals and slug
 * redirects of both pages, in the folded page's source, and the trust
 * proposals, loops and other pages' facts that point at their facts (dropping
 * a duplicate fact deletes its proposals and clears a loop's pointer and a
 * superseded_by pointing at it). The difference is
 * the record: for a row that changed, the columns that changed with their
 * values before and the whole row after; a dropped row whole; an added row
 * whole. Vector
 * and generated columns are left out (a merge never changes them; a dropped
 * fact put back gets its embedding again from the cycle's embed-facts phase).
 * The first read locks its rows until the merge commits, and the record keeps
 * only the merge's own work: a row another writer adds to the kept page in
 * between is never recorded, so an undo never removes it. A row that arrived
 * after the first read and that the merge changed all the same has no values
 * from before: the merge throws MergeRacedError and runs again.
 *
 * `undoMerge` puts every recorded row back exactly, in one transaction, and
 * brings the folded page back, but only when nothing the merge changed has
 * changed since: each changed row still holds the values the merge wrote,
 * each added row is still there as written, each dropped row is still gone,
 * the folded page is still the one the merge retired and the kept page is
 * live. Anything else refuses, names how many rows moved on and, when a later
 * merge touched either page, that merge to undo first. Rows other writes
 * added to the kept page after the merge stay with it. A loop that points at
 * a dropped fact may change in other columns meanwhile; only its pointer is
 * compared and put back.
 */
import type { Engine } from "./engine/interface.ts";

type Row = Record<string, unknown>;

interface Scope {
  table: string;
  /** Identity column; null = the whole row is its identity (tables keyed by their values). */
  key: "id" | null;
  /** A keyless table's page column: the merge only drops the folded page's rows and copies them onto the kept one. */
  slugCol?: string;
  /**
   * "changed": a later write may change the row's other columns without
   * blocking the undo (it restores only the columns the merge changed). For
   * rows that only point at a fact the merge dropped (a loop's fact_id).
   */
  compare?: "changed";
  /** $1 folded slug, $2 kept slug, $3 source. */
  where: string;
}

/** The facts about or taken from both pages: the rows that refer to one go with it when the merge drops it as a duplicate. */
const PAGE_FACTS = "(SELECT f.id FROM entity_facts f WHERE f.source_id = $3 AND (f.entity_slug IN ($1, $2) OR f.source_markdown_slug IN ($1, $2) OR f.source_slug IN ($1, $2)))";

const SCOPES: readonly Scope[] = [
  // With the facts of other pages that point (superseded_by) at one of them: dropping it clears that pointer (SET NULL).
  { table: "entity_facts", key: "id", where: `source_id = $3 AND (entity_slug IN ($1, $2) OR source_markdown_slug IN ($1, $2) OR source_slug IN ($1, $2)) OR superseded_by IN ${PAGE_FACTS}` },
  // Dropping a duplicate fact deletes its trust proposals (ON DELETE CASCADE) and clears a loop's pointer to it (SET NULL).
  { table: "trust_proposals", key: "id", where: `(target_id IN ${PAGE_FACTS} OR related_id IN ${PAGE_FACTS})` },
  { table: "open_loops", key: "id", compare: "changed", where: `fact_id IN ${PAGE_FACTS}` },
  { table: "links", key: "id", where: "source_id = $3 AND (source_slug IN ($1, $2) OR target_slug IN ($1, $2))" },
  { table: "timeline_events", key: "id", where: "source_id = $3 AND slug IN ($1, $2)" },
  { table: "tags", key: null, slugCol: "slug", where: "source_id = $3 AND slug IN ($1, $2)" },
  // The merge moves declared aliases by slug alone (slugs are brain-global); $3 only types the parameter.
  { table: "page_aliases", key: null, slugCol: "slug", where: "slug IN ($1, $2) AND $3::text IS NOT NULL" },
  { table: "fact_withdrawals", key: null, slugCol: "entity_slug", where: "source_id = $3 AND entity_slug IN ($1, $2)" },
  { table: "slug_aliases", key: "id", where: "source_id = $3 AND (alias_slug IN ($1, $2) OR canonical_slug IN ($1, $2))" },
];

export interface TableChanges {
  /** `before`: the changed columns' old values; `after`: the whole row as the merge left it. */
  updated: Array<{ id: number; before: Row; after: Row }>;
  deleted: Row[];
  inserted: Row[];
}

export type MergeChanges = Record<string, TableChanges>;
export type MergeSnapshot = Record<string, Row[]>;

/** The merge changed or dropped a row that was not there when it read what it would change. */
export class MergeRacedError extends Error {
  constructor(fromSlug: string, toSlug: string) {
    super(`the rows of ${fromSlug} and ${toSlug} kept changing while they were merged; nothing was merged, try again`);
  }
}

const COLUMN_RE = /^[a-z_][a-z0-9_]*$/;
const HEAVY_TYPES = ["vector", "halfvec", "sparsevec", "tsvector"];

/** Columns left out of the snapshot, per table: vectors and generated columns. */
async function skippedColumns(tx: Engine): Promise<Map<string, string[]>> {
  const r = await tx.query<{ table_name: string; column_name: string }>(
    `SELECT table_name, column_name FROM information_schema.columns
      WHERE table_schema = current_schema() AND table_name = ANY($1::text[])
        AND (udt_name = ANY($2::text[]) OR is_generated <> 'NEVER')`,
    [SCOPES.map((s) => s.table), HEAVY_TYPES],
  );
  const out = new Map<string, string[]>();
  for (const row of r.rows) out.set(row.table_name, [...(out.get(row.table_name) ?? []), row.column_name]);
  return out;
}

/**
 * Every row a merge of `fromSlug` into `toSlug` in `sourceId` can touch. With
 * `lock`, the rows are locked until the merge commits, so no other writer
 * changes or deletes one of them between the two reads. With `since` (the
 * first read), the rows it held are read again by id too, so a row the merge
 * moved out of the scope's terms (a loop whose fact went) still shows up;
 * `written` collects the rows this transaction itself wrote.
 */
export async function snapshotMerge(
  tx: Engine, fromSlug: string, toSlug: string, sourceId: string, opts: { lock?: boolean; since?: MergeSnapshot; written?: Set<Row> } = {},
): Promise<MergeSnapshot> {
  const skip = await skippedColumns(tx);
  const out: MergeSnapshot = {};
  for (const s of SCOPES) {
    const params: unknown[] = [fromSlug, toSlug, sourceId, skip.get(s.table) ?? []];
    let byId = "";
    if (s.key === "id" && opts.since) {
      params.push((opts.since[s.table] ?? []).map((r) => Number(r.id)));
      byId = " OR t.id = ANY($5::bigint[])";
    }
    // scope: upstream the merge already confined both pages to one source; this reads the rows it moves
    const r = await tx.query<{ row: Row; own: boolean }>(
      `SELECT to_jsonb(t) - $4::text[] AS row, t.xmin = pg_current_xact_id()::xid AS own FROM ${s.table} t WHERE (${s.where})${byId}${opts.lock ? " FOR UPDATE" : ""}`,
      params,
    );
    out[s.table] = r.rows.map((x) => x.row);
    for (const x of r.rows) if (x.own) opts.written?.add(x.row);
  }
  return out;
}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const rowKey = (r: Row) => JSON.stringify(r);

/**
 * What the merge of `fromSlug` into `toSlug` changed between two snapshots.
 * Only the merge's own work counts, never a row another writer added to the
 * kept page meanwhile: an id row must have been in the first read (locked
 * there), or be the merge's redirect; a keyless row dropped must be the
 * folded page's, and one added must be a copy of a folded page's row.
 */
export function diffSnapshots(before: MergeSnapshot, after: MergeSnapshot, fromSlug: string, toSlug: string): MergeChanges {
  const out: MergeChanges = {};
  for (const s of SCOPES) {
    const pre = before[s.table] ?? [];
    const post = after[s.table] ?? [];
    const changes: TableChanges = { updated: [], deleted: [], inserted: [] };
    if (s.key === "id") {
      const postById = new Map(post.map((r) => [Number(r.id), r]));
      const preIds = new Set<number>();
      for (const b of pre) {
        const id = Number(b.id);
        preIds.add(id);
        const a = postById.get(id);
        if (!a) {
          changes.deleted.push(b);
          continue;
        }
        const cols = Object.keys(b).filter((c) => !same(b[c], a[c]));
        if (cols.length) changes.updated.push({ id, before: pick(b, cols), after: s.compare === "changed" ? pick(a, cols) : a });
      }
      for (const a of post) {
        if (!preIds.has(Number(a.id)) && s.table === "slug_aliases" && a.alias_slug === fromSlug) changes.inserted.push(a);
      }
    } else {
      const col = s.slugCol!;
      const preKeys = new Set(pre.map(rowKey));
      const postKeys = new Set(post.map(rowKey));
      const folded = pre.filter((r) => r[col] === fromSlug);
      const copyOf = (r: Row) => folded.some((p) => Object.keys(r).every((c) => c === col || c === "created_at" || same(p[c], r[c])));
      changes.deleted = folded.filter((r) => !postKeys.has(rowKey(r)));
      changes.inserted = post.filter((r) => !preKeys.has(rowKey(r)) && r[col] === toSlug && copyOf(r));
    }
    if (changes.updated.length + changes.deleted.length + changes.inserted.length) out[s.table] = changes;
  }
  return out;
}

/** Whether the merge wrote a row (`written`) that was not in its first read and that its record does not hold as added. */
export function wroteUnrecorded(before: MergeSnapshot, after: MergeSnapshot, written: ReadonlySet<Row>, changes: MergeChanges): boolean {
  return SCOPES.some((s) => {
    const key = (r: Row) => (s.key === "id" ? String(r.id) : rowKey(r));
    const known = new Set([...(before[s.table] ?? []), ...(changes[s.table]?.inserted ?? [])].map(key));
    return (after[s.table] ?? []).some((r) => written.has(r) && !known.has(key(r)));
  });
}

function pick(r: Row, cols: string[]): Row {
  return Object.fromEntries(cols.map((c) => [c, r[c]]));
}

/** Rows in a record, per table, for a summary. */
export function changeCounts(changes: MergeChanges): Record<string, number> {
  return Object.fromEntries(Object.entries(changes).map(([t, c]) => [t, c.updated.length + c.deleted.length + c.inserted.length]));
}

function columns(r: Row): string {
  const cols = Object.keys(r);
  for (const c of cols) if (!COLUMN_RE.test(c)) throw new Error(`merge record: unexpected column name ${JSON.stringify(c)}`);
  return cols.map((c) => `"${c}"`).join(", ");
}

/** How many recorded rows no longer hold what the merge left, per table. */
async function driftedRows(tx: Engine, changes: MergeChanges): Promise<Record<string, number>> {
  const skip = await skippedColumns(tx);
  const drift: Record<string, number> = {};
  for (const s of SCOPES) {
    const c = changes[s.table];
    if (!c) continue;
    const skipped = skip.get(s.table) ?? [];
    let n = 0;
    if (s.key === "id") {
      const ids = [...c.updated.map((u) => u.id), ...c.deleted.map((r) => Number(r.id)), ...c.inserted.map((r) => Number(r.id))];
      const r = await tx.query<{ row: Row }>(
        `SELECT to_jsonb(t) - $2::text[] AS row FROM ${s.table} t WHERE t.id = ANY($1::bigint[]) FOR UPDATE`,
        [ids, skipped],
      );
      const now = new Map(r.rows.map((x) => [Number(x.row.id), x.row]));
      for (const u of c.updated) if (!holds(now.get(u.id), u.after)) n++;
      for (const d of c.deleted) if (now.has(Number(d.id))) n++;
      for (const i of c.inserted) if (!holds(now.get(Number(i.id)), i)) n++;
    } else {
      for (const d of c.deleted) if (await rowExists(tx, s.table, d, skipped)) n++;
      for (const i of c.inserted) if (!(await rowExists(tx, s.table, i, skipped))) n++;
    }
    if (n) drift[s.table] = n;
  }
  return drift;
}

/** The current row still holds every recorded column's value (columns added by a later migration are not compared). */
function holds(cur: Row | undefined, recorded: Row): boolean {
  return cur !== undefined && Object.keys(recorded).every((c) => same(cur[c], recorded[c]));
}

async function rowExists(tx: Engine, table: string, row: Row, skipped: string[]): Promise<boolean> {
  // Keyless tables hold scalars only, so containment is equality on every recorded column.
  const r = await tx.query(`SELECT 1 FROM ${table} t WHERE (to_jsonb(t) - $2::text[]) @> $1::text::jsonb LIMIT 1 FOR UPDATE`, [JSON.stringify(row), skipped]);
  return r.rows.length > 0;
}

/** Throw (rolling the undo back) unless a restoring statement hit exactly one row. */
function one(rows: unknown[], what: string): void {
  if (rows.length !== 1) throw new Error(`merge undo: ${what} matched ${rows.length} row(s), expected 1; nothing was changed`);
}

/** Put every recorded row back: added rows go, dropped rows return, changed columns get their old values. */
async function restoreRows(tx: Engine, changes: MergeChanges): Promise<void> {
  const skip = await skippedColumns(tx);
  for (const s of SCOPES) {
    const c = changes[s.table];
    if (!c) continue;
    for (const i of c.inserted) {
      const del = s.key === "id"
        ? await tx.query(`DELETE FROM ${s.table} WHERE id = $1 RETURNING 1 AS one`, [Number(i.id)])
        : await tx.query(`DELETE FROM ${s.table} t WHERE (to_jsonb(t) - $2::text[]) @> $1::text::jsonb RETURNING 1 AS one`, [JSON.stringify(i), skip.get(s.table) ?? []]);
      one(del.rows, `removing an added ${s.table} row`);
    }
  }
  for (const s of SCOPES) {
    // Newest first: a dropped fact may point (superseded_by) at a newer dropped one.
    const dropped = [...(changes[s.table]?.deleted ?? [])].sort((a, b) => Number(b.id ?? 0) - Number(a.id ?? 0));
    for (const d of dropped) {
      const cols = columns(d);
      await tx.query(`INSERT INTO ${s.table} (${cols}) SELECT ${cols} FROM jsonb_populate_record(NULL::${s.table}, $1::text::jsonb)`, [JSON.stringify(d)]);
    }
  }
  for (const s of SCOPES) {
    for (const u of changes[s.table]?.updated ?? []) {
      const set = Object.keys(u.before).map((col) => {
        if (!COLUMN_RE.test(col)) throw new Error(`merge record: unexpected column name ${JSON.stringify(col)}`);
        return `"${col}" = r."${col}"`;
      }).join(", ");
      const upd = await tx.query(
        `UPDATE ${s.table} AS t SET ${set} FROM jsonb_populate_record(NULL::${s.table}, $1::text::jsonb) AS r WHERE t.id = $2 RETURNING 1 AS one`,
        [JSON.stringify(u.before), u.id],
      );
      one(upd.rows, `restoring ${s.table} row ${u.id}`);
    }
  }
}

export interface MergeRecordRow {
  id: number;
  source_id: string;
  from_slug: string;
  to_slug: string;
  merged_by: string | null;
  changes: MergeChanges;
  stub_deleted_at: string;
  merged_at: string;
  undone_at: string | null;
}

export async function writeMergeRecord(
  tx: Engine,
  rec: { source_id: string; from_slug: string; to_slug: string; merged_by: string | null; changes: MergeChanges },
): Promise<number> {
  const r = await tx.query<{ id: number }>(
    // scope: operator-only the merge already confined both pages to rec.source_id; this stamps the folded page's deletion time
    `INSERT INTO entity_merges (source_id, from_slug, to_slug, merged_by, changes, stub_deleted_at)
     SELECT $1, $2, $3, $4, $5::text::jsonb, p.deleted_at FROM pages p WHERE p.slug = $2
     RETURNING id`,
    [rec.source_id, rec.from_slug, rec.to_slug, rec.merged_by, JSON.stringify(rec.changes)],
  );
  return Number(r.rows[0]!.id);
}

export async function readMergeRecord(engine: Engine, id: number): Promise<MergeRecordRow | null> {
  const r = await engine.query<MergeRecordRow>(
    // scope: operator-only a merge record is read by its id from the trusted local CLI
    `SELECT id, source_id, from_slug, to_slug, merged_by, changes, stub_deleted_at::text AS stub_deleted_at,
            merged_at::text AS merged_at, undone_at::text AS undone_at
       FROM entity_merges WHERE id = $1`,
    [id],
  );
  const row = r.rows[0];
  return row ? { ...row, id: Number(row.id) } : null;
}

/** Merges still in place, newest first (one source, or every source). */
export async function listMergeRecords(engine: Engine, sourceId?: string, limit = 50): Promise<Array<Omit<MergeRecordRow, "changes"> & { rows: number }>> {
  const r = await engine.query<Omit<MergeRecordRow, "changes"> & { rows: number }>(
    // scope: operator-only the trusted local CLI lists the merge records of the source it names, or all
    `SELECT id, source_id, from_slug, to_slug, merged_by, stub_deleted_at::text AS stub_deleted_at,
            merged_at::text AS merged_at, undone_at::text AS undone_at,
            (SELECT COALESCE(sum(jsonb_array_length(v->'updated') + jsonb_array_length(v->'deleted') + jsonb_array_length(v->'inserted')), 0)
               FROM jsonb_each(changes) AS e(k, v))::int AS rows
       FROM entity_merges WHERE undone_at IS NULL AND ($1::text IS NULL OR source_id = $1)
      ORDER BY id DESC LIMIT $2`,
    [sourceId ?? null, limit],
  );
  return r.rows.map((x) => ({ ...x, id: Number(x.id) }));
}

export type UndoOutcome =
  | { status: "undone"; id: number; from_slug: string; to_slug: string; rows: number }
  | { status: "refused"; id: number; reason: string; drift?: Record<string, number>; later_merge?: number };

/**
 * Undo merge `id`: restore every row it recorded and bring the folded page
 * back, or refuse and change nothing (see the module comment).
 */
export async function undoMerge(
  engine: Engine,
  id: number,
  opts: { undone_by?: string; lock: (tx: Engine, from: string, to: string, owner: string) => Promise<void>; marker: (tx: Engine, slug: string, owner: string, marker: Record<string, unknown>) => Promise<void> },
): Promise<UndoOutcome> {
  return engine.transaction(async (tx) => {
    const rec = await readMergeRecord(tx, id);
    if (!rec) return { status: "refused", id, reason: `no merge record ${id}` };
    await opts.lock(tx, rec.from_slug, rec.to_slug, rec.source_id);
    // scope: operator-only re-reads the one merge record named by id, under the merge's locks
    const fresh = await tx.query<{ undone_at: string | null }>(`SELECT undone_at::text AS undone_at FROM entity_merges WHERE id = $1 FOR UPDATE`, [id]);
    if (fresh.rows[0]?.undone_at) return { status: "refused", id, reason: `merge ${id} was already undone at ${fresh.rows[0].undone_at}` };
    const later = await tx.query<{ id: number }>(
      `SELECT id FROM entity_merges
        WHERE id > $1 AND source_id = $2 AND undone_at IS NULL
          AND (from_slug IN ($3, $4) OR to_slug IN ($3, $4))
        ORDER BY id DESC LIMIT 1`,
      [id, rec.source_id, rec.from_slug, rec.to_slug],
    );
    const laterId = later.rows[0] ? Number(later.rows[0].id) : undefined;
    const refuse = (reason: string, drift?: Record<string, number>): UndoOutcome => ({
      status: "refused", id, reason: laterId !== undefined ? `${reason}; merge ${laterId} touched these pages later: undo it first` : reason,
      ...(drift ? { drift } : {}), ...(laterId !== undefined ? { later_merge: laterId } : {}),
    });
    const stub = await tx.query<{ deleted_at: string | null; source_id: string }>(
      // scope: operator-only reads the folded page by its global slug; its source is compared with the record's below
      `SELECT deleted_at::text AS deleted_at, source_id FROM pages WHERE slug = $1`,
      [rec.from_slug],
    );
    const stubRow = stub.rows[0];
    if (!stubRow || stubRow.source_id !== rec.source_id || stubRow.deleted_at !== rec.stub_deleted_at) {
      return refuse(`${rec.from_slug} changed since the merge (it was brought back, written again or purged)`);
    }
    const kept = await tx.query(`SELECT 1 FROM pages WHERE slug = $1 AND source_id = $2 AND deleted_at IS NULL`, [rec.to_slug, rec.source_id]);
    if (kept.rows.length === 0) return refuse(`${rec.to_slug} is no longer a live page`);
    const drift = await driftedRows(tx, rec.changes);
    const drifted = Object.values(drift).reduce((a, b) => a + b, 0);
    if (drifted > 0) return refuse(`${drifted} row(s) the merge changed were changed again since`, drift);

    await restoreRows(tx, rec.changes);
    await tx.query(`UPDATE pages SET deleted_at = NULL, updated_at = NOW() WHERE slug = $1`, [rec.from_slug]);
    const at = new Date().toISOString();
    await opts.marker(tx, rec.from_slug, rec.source_id, { unmerged_from: rec.to_slug, merge_id: id, unmerged_at: at });
    await opts.marker(tx, rec.to_slug, rec.source_id, { unmerged: rec.from_slug, merge_id: id, unmerged_at: at });
    await tx.query(`UPDATE entity_merges SET undone_at = NOW(), undone_by = $2 WHERE id = $1`, [id, opts.undone_by ?? null]);
    const rows = Object.values(changeCounts(rec.changes)).reduce((a, b) => a + b, 0);
    return { status: "undone", id, from_slug: rec.from_slug, to_slug: rec.to_slug, rows };
  });
}
