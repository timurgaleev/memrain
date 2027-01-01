/**
 * A page write never changes a facts or takes row that a more trusted writer
 * put there.
 *
 * `putPage` calls {@link keepTrustedRows} under the page lock, once the new
 * body is known, so every way to change a body passes here. A row of a higher
 * tier that the write changed or dropped goes back as it was. What the writer
 * wanted waits in `trust_proposals` (migration 261) for the owner, filed in the
 * same transaction. It is not put into the page: the page, its rows and the
 * search index keep one answer.
 *
 * Who wrote a row is read from the page's history: the writer of the version
 * that introduced the identical row. The tier stored on a fact or take cannot
 * tell, because a row takes the lowest tier its page ever had. When the history
 * does not say (a version was pruned), the row counts as protected.
 */
import { createHash } from "node:crypto";
import type { Engine } from "./engine/interface.ts";
import { FENCE_BRANDS, fenceMarkers, hasRepeatedFenceMarker, locateFenceMarkers, type FenceBrand, type FenceKind } from "./fence-shared.ts";
import { parseFactsFence, renderFactsFence, type ParsedFact } from "./facts-fence.ts";
import { parseTakesFence, renderTakesFence, type ParsedFenceTake } from "./synthesis/takes-fence.ts";
import { OperationError } from "./operation-error.ts";
import { principalTier, tierOfRank, trustRank, type TrustTier } from "./trust-tier.ts";

type Queryable = Pick<Engine, "query">;
export type FenceRow = ParsedFact | ParsedFenceTake;

export const KINDS: readonly FenceKind[] = ["facts", "takes"];
/** Versions read per query, and at most, to find who wrote a row. */
const HISTORY_BATCH = 50;
const HISTORY_MAX = 500;

/** A row of a more trusted writer that the write left in place. */
export interface KeptRow {
  fence: FenceKind;
  row: number;
  /** The proposal that waits for the owner; absent when the write only left the fence out. */
  proposal_id?: number;
}

interface PendingRow extends KeptRow {
  tier: TrustTier;
  oldHash: string;
  /** What the writer wanted at this row (null: no row); undefined files nothing. */
  proposed?: FenceRow | null;
}

export interface FenceState {
  rows: FenceRow[];
  /** One fence, both markers, every row understood, no number twice. */
  readable: boolean;
  /** The fence with its markers, and where it sits; null when there is no complete fence. */
  block: { text: string; start: number; end: number; brand: FenceBrand } | null;
  /** Any marker of this kind counts, a stray one too. */
  present: boolean;
}

export function readFence(body: string, kind: FenceKind): FenceState {
  const loc = locateFenceMarkers(body, kind, true);
  if (loc === null) return { rows: [], readable: true, block: null, present: false };
  if (loc.brand === "both") return { rows: [], readable: false, block: null, present: true };
  const warnings: string[] = [];
  let rows: FenceRow[];
  if (kind === "facts") rows = parseFactsFence(body, warnings);
  else {
    const parsed = parseTakesFence(body);
    rows = parsed.takes;
    // The holder's spelling is advice; the row is stored either way.
    warnings.push(...parsed.warnings.filter(w => !w.startsWith("TAKES_HOLDER_INVALID")));
  }
  const whole = loc.beginLine >= 0 && loc.endLine > loc.beginLine;
  // The first row of a number is the one the reconcile projects.
  const seen = new Set<number>();
  const first = rows.filter(r => !seen.has(r.rowNum) && seen.add(r.rowNum));
  return {
    rows: first,
    readable: whole && warnings.length === 0 && first.length === rows.length && !hasRepeatedFenceMarker(body, kind),
    block: whole ? { text: body.slice(loc.beginIdx, loc.endIdx + loc.end.length), start: loc.beginIdx, end: loc.endIdx + loc.end.length, brand: loc.brand } : null,
    present: true,
  };
}

/** The row's content without its number. A later scan may restamp a redaction marker, so its label does not count. */
function rowKey(row: FenceRow): string {
  const { rowNum: _rowNum, ...content } = row;
  return JSON.stringify(content).replace(/\[REDACTED[^\]]*\]/g, "[REDACTED]");
}

export function rowHash(row: FenceRow | null): string {
  return row === null ? "none" : createHash("sha256").update(rowKey(row)).digest("hex");
}

export function renderFence(kind: FenceKind, rows: readonly FenceRow[], brand: FenceBrand): string {
  return kind === "facts" ? renderFactsFence(rows as ParsedFact[], brand) : renderTakesFence(rows as ParsedFenceTake[], brand);
}

function writerRank(writtenBy: string | null, principal: string | null): number {
  return trustRank(writtenBy === "connector-github" ? "external" : principalTier(principal));
}

function refuse(kind: FenceKind): never {
  throw new OperationError(
    "invalid_params",
    `the ${kind} table in this body cannot be read, and the page holds ${kind} rows written by someone more trusted; nothing was written`,
    `Keep one ${kind} table with both markers, one number per row and no broken row, or leave the table out: the page keeps its own.`,
  );
}

interface Version { version_n: number; body_snapshot: string; written_by: string | null; written_by_principal: string | null; marker: boolean }

/** Which numbers carry each content: two rows may say the same. */
function numbersByKey(rows: readonly FenceRow[]): Map<string, Set<number>> {
  const out = new Map<string, Set<number>>();
  for (const r of rows) out.set(rowKey(r), (out.get(rowKey(r)) ?? new Set()).add(r.rowNum));
  return out;
}

/**
 * Per name, the version that deleted it before the page now on it was written.
 * What the deleted page held says nothing about the new page's rows. A restored
 * page is the same page; a missing successor leaves it open, so the older rows
 * count, and the prune keeps both versions (page-version-prune.ts). An empty
 * body marked `deleted_at` by a writer has the empty body's hash, a real
 * deletion keeps the page's.
 */
// scope: operator-only the prune reads every page; pageStart below narrows it to one page putPage holds; version numbers only
export const PAGE_STARTS = `SELECT d.slug, MAX(d.version_n)::int AS n
   FROM page_versions d JOIN page_versions s ON s.slug = d.slug AND s.version_n = d.version_n + 1
  WHERE d.body_snapshot = '' AND d.compiled_truth_snapshot ? 'deleted_at' AND d.hash_new <> '${createHash("sha256").update("").digest("hex")}'
    AND NOT (s.body_snapshot = '' AND s.compiled_truth_snapshot ? 'restored_at')`;

/** SQL for "this body has a table of this kind", as {@link lastFence} looks for one. */
export const hasTableSql = (kind: FenceKind, body: string): string =>
  `(${FENCE_BRANDS.map(brand => `position('${fenceMarkers(kind, brand).begin}' IN ${body}) > 0`).join(" OR ")})`;

/** The version the page now on this name began after, or 0. */
async function pageStart(tx: Queryable, slug: string): Promise<number> {
  // scope: upstream the page putPage fenced to the caller's source and holds locked; version numbers only
  const { rows } = await tx.query<{ n: number }>(`${PAGE_STARTS} AND d.slug = $1 GROUP BY d.slug`, [slug]);
  return Number(rows[0]?.n ?? 0);
}

/** A writer of the page and its last version. The prune keeps the last version of each. */
interface PageWriter { rank: number; last: number }

/** The highest rank of who wrote after version `n`: whoever wrote a version missing after it is among them. */
function rankSince(writers: readonly PageWriter[], n: number): number {
  return Math.max(-1, ...writers.filter(w => w.last > n).map(w => w.rank));
}

/**
 * The tier of whoever introduced each of `touched`, by row number. A row whose
 * introduction the kept history does not show gets `owner`.
 *
 * A row is its number and its content. The same content at another number that
 * the next version no longer has there is the row moved: it keeps the higher
 * tier of its writer and of whoever moved it. A second row with the content of
 * one that stayed is a new row of its own writer.
 *
 * Rows outlive a body that lost its table, so a version without one does not
 * end a row: the walk goes on from the last table before it, and the row keeps
 * the higher tier of the two sides. It ends at `start`, where this page began.
 * Across missing versions a row may have gone and come back, so it takes the
 * tier of anyone who may have written them.
 */
async function rowAuthors(
  tx: Queryable, slug: string, kind: FenceKind, touched: readonly FenceRow[], base: readonly FenceRow[], newest: number, start: number, writers: readonly PageWriter[],
): Promise<Map<number, TrustTier>> {
  const owner = trustRank("owner");
  const open = new Map(touched.map(r => [r.rowNum, { key: rowKey(r), at: new Set([r.rowNum]), floor: -1 }]));
  const out = new Map<number, TrustTier>();
  const settle = (row: number, rank: number) => {
    out.set(row, tierOfRank(Math.max(open.get(row)!.floor, rank)));
    open.delete(row);
  };
  // The version after the one being read: its rows, and who wrote it.
  let newer = { rows: numbersByKey(base), rank: owner };
  let below = newest + 1;
  let gap = false;
  for (let read = 0; open.size > 0 && read < HISTORY_MAX; read += HISTORY_BATCH) {
    const { rows } = await tx.query<Version>(
      // scope: upstream the page putPage fenced to the caller's source and holds locked; its own history
      `SELECT version_n, body_snapshot, written_by, written_by_principal,
              (body_snapshot = '' AND (compiled_truth_snapshot ? 'deleted_at' OR compiled_truth_snapshot ? 'restored_at'
                OR compiled_truth_snapshot ? 'renamed_from')) AS marker
         FROM page_versions WHERE slug = $1 AND version_n < $2 AND version_n > $3 ORDER BY version_n DESC LIMIT ${HISTORY_BATCH}`,
      [slug, below, start],
    );
    let bare = false;
    for (const v of rows) {
      if (Number(v.version_n) !== below - 1) gap = true;
      below = Number(v.version_n);
      if (v.marker) continue;
      const fence = readFence(v.body_snapshot, kind);
      if (!fence.present && !gap) {
        bare = true;
        break;
      }
      const there = numbersByKey(fence.rows);
      const missing = gap ? rankSince(writers, below) : -1;
      for (const [row, seen] of [...open]) {
        seen.floor = Math.max(seen.floor, missing);
        const now = there.get(seen.key) ?? new Set<number>();
        const at = new Set([...seen.at].filter(n => now.has(n)));
        if (at.size < seen.at.size) {
          // Not here under this number: the next version's writer added the row or moved it.
          seen.floor = Math.max(seen.floor, gap ? owner : newer.rank);
          for (const n of now) if (!newer.rows.get(seen.key)?.has(n)) at.add(n);
        }
        seen.at = at;
        if (at.size === 0) settle(row, seen.floor);
      }
      newer = { rows: there, rank: writerRank(v.written_by, v.written_by_principal) };
      gap = false;
    }
    if (bare) {
      const before = await lastFence(tx, slug, kind, start, below);
      if (before === null) {
        for (const row of [...open.keys()]) settle(row, newer.rank);
        break;
      }
      const missing = before.gap ? rankSince(writers, before.version) : -1;
      for (const seen of open.values()) seen.floor = Math.max(seen.floor, newer.rank, missing);
      below = before.version + 1;
    } else if (rows.length < HISTORY_BATCH) break;
  }
  // The page's first version introduced what is still open, if it is on file.
  for (const row of [...open.keys()]) settle(row, below === start + 1 ? newer.rank : owner);
  return out;
}

/** Numbers of the page's stored live rows of this kind. */
async function storedNumbers(tx: Queryable, slug: string, kind: FenceKind): Promise<Set<number>> {
  const { rows } = await tx.query<{ n: number }>(
    kind === "facts"
      // scope: upstream the locked page's own rows; numbers only
      ? "SELECT row_num AS n FROM entity_facts WHERE source_markdown_slug = $1 AND forgotten_at IS NULL AND row_num IS NOT NULL"
      // scope: upstream the locked page's own rows; numbers only
      : "SELECT row_num AS n FROM synth_takes WHERE source_ref = $1 AND active AND row_num IS NOT NULL",
    [slug],
  );
  return new Set(rows.map(r => Number(r.n)));
}

/** The page's last version (before `below`) whose body had this fence, for a page whose rows outlived it. */
async function lastFence(tx: Queryable, slug: string, kind: FenceKind, start: number, below: number | null = null): Promise<{ rows: FenceRow[]; version: number; gap: boolean } | null> {
  const { rows } = await tx.query<{ version_n: number; body_snapshot: string; gap: boolean }>(
    // scope: upstream the page putPage fenced to the caller's source and holds locked; its own history
    `SELECT v.version_n, v.body_snapshot,
            (SELECT COUNT(*) FROM page_versions m WHERE m.slug = v.slug AND m.version_n > v.version_n AND m.version_n < $2::int)
              < $2::int - v.version_n - 1 AS gap
       FROM page_versions v
      WHERE v.slug = $1 AND ${hasTableSql(kind, "v.body_snapshot")}
        AND ($2::int IS NULL OR v.version_n < $2::int) AND v.version_n > $3
      ORDER BY v.version_n DESC LIMIT 1`,
    [slug, below, start],
  );
  const v = rows[0];
  return v === undefined ? null : { rows: readFence(v.body_snapshot, kind).rows, version: Number(v.version_n), gap: v.gap === true };
}

export interface GuardedWrite {
  body: string;
  kept: PendingRow[];
}

/**
 * The body to store: `body` with every row of a more trusted writer as the
 * page has it. `current` is the live page row read under its lock; a deleted
 * page protects nothing, a write on its name starts a new one.
 */
export async function keepTrustedRows(
  tx: Queryable,
  write: { slug: string; writtenBy: string | null; principal: string | null; body: string },
  current: { markdown_body: string; version_n: number },
): Promise<GuardedWrite> {
  const rank = writerRank(write.writtenBy, write.principal);
  const out: GuardedWrite = { body: write.body, kept: [] };
  if (rank >= trustRank("owner") || write.body === current.markdown_body) return out;
  let start = 0;
  let writers: PageWriter[] | undefined;
  for (const kind of KINDS) {
    const cur = readFence(current.markdown_body, kind);
    const inc = readFence(out.body, kind);
    if (cur.block?.text === inc.block?.text && cur.readable === inc.readable && cur.present === inc.present && cur.rows.length > 0) continue;
    if (cur.rows.length === 0 && !inc.present) continue;
    if (writers === undefined) {
      start = await pageStart(tx, write.slug);
      writers = await pageWriters(tx, write.slug, start);
    }
    if (rankSince(writers, start) <= rank) return out;

    let base = cur.rows;
    let version = Number(current.version_n);
    let numbers = new Set<number>();
    // The body lost its fence but the rows it projected are still live: they are the page's rows.
    const retained = base.length === 0;
    if (retained) {
      numbers = await storedNumbers(tx, write.slug, kind);
      const last = numbers.size === 0 ? null : await lastFence(tx, write.slug, kind, start);
      if (last === null) continue;
      base = last.rows.filter(r => numbers.has(r.rowNum));
      version = last.version;
    }
    const incoming = new Map(inc.rows.map(r => [r.rowNum, r]));
    const wholeFence = !inc.present || (inc.readable && inc.rows.length === 0);
    // A table that was broken before this write is judged by the rows it still shows; breaking one touches them all.
    const broke = !inc.readable && (cur.readable || hasRepeatedFenceMarker(out.body, kind));
    const touched = wholeFence || broke || retained ? base : base.filter(r => {
      const now = incoming.get(r.rowNum);
      return now === undefined || rowKey(now) !== rowKey(r);
    });
    if (touched.length === 0) continue;
    const authors = await rowAuthors(tx, write.slug, kind, touched, base, version, start, writers);
    const tierOf = (r: FenceRow): TrustTier => authors.get(r.rowNum) ?? "owner";
    const mine = touched.filter(r => trustRank(tierOf(r)) > rank);
    if (mine.length === 0) continue;
    if (!inc.readable) refuse(kind);

    const pending = (r: FenceRow): PendingRow => ({ fence: kind, row: r.rowNum, tier: tierOf(r), oldHash: rowHash(r) });
    if (wholeFence && cur.block !== null) {
      // The write says nothing about the rows, so the whole block stays, the writer's own rows too.
      out.body = inc.block === null ? appendBlock(out.body, kind, cur.block.text)
        : out.body.slice(0, inc.block.start) + cur.block.text + out.body.slice(inc.block.end);
      out.kept.push(...mine.map(pending));
    } else {
      const mineAt = new Map(mine.map(r => [r.rowNum, r]));
      let next = [...numbers, ...base.map(r => r.rowNum), ...inc.rows.map(r => r.rowNum)].reduce((max, n) => Math.max(max, n), 0);
      const merged: FenceRow[] = [...mine];
      for (const r of inc.rows) {
        if (!mineAt.has(r.rowNum)) merged.push(r);
        // The writer numbered from 1 because the page showed no table: a new row, not a change.
        else if (retained) merged.push({ ...r, rowNum: ++next });
      }
      merged.sort((a, b) => a.rowNum - b.rowNum);
      const same = cur.block !== null && merged.length === cur.rows.length
        && merged.every((r, i) => r.rowNum === cur.rows[i]!.rowNum && rowKey(r) === rowKey(cur.rows[i]!));
      const block = same ? cur.block!.text : renderFence(kind, merged, inc.block!.brand);
      out.body = out.body.slice(0, inc.block!.start) + block + out.body.slice(inc.block!.end);
      const held = new Set(mine.map(rowKey));
      for (const r of mine) {
        const p = pending(r);
        const want = incoming.get(r.rowNum);
        if (!retained) {
          // A renumbered table shows another kept row here: nobody asked to replace this one with it.
          const proposed = want === undefined || held.has(rowKey(want)) ? null : want;
          if (proposed !== null || r.active) p.proposed = proposed;
        }
        out.kept.push(p);
      }
    }
    // Text around the fence can hide it (an open code block): never store a body that lost the row.
    const after = new Map(readFence(out.body, kind).rows.map(r => [r.rowNum, rowKey(r)]));
    if (mine.some(r => after.get(r.rowNum) !== rowKey(r))) refuse(kind);
  }
  return out;
}

/** Who wrote the page since it began. */
async function pageWriters(tx: Queryable, slug: string, start: number): Promise<PageWriter[]> {
  const { rows } = await tx.query<{ written_by: string | null; written_by_principal: string | null; last: number }>(
    // scope: upstream the page putPage fenced to the caller's source and holds locked; its writers only
    `SELECT written_by, written_by_principal, MAX(version_n)::int AS last FROM page_versions
      WHERE slug = $1 AND version_n > $2 GROUP BY written_by, written_by_principal`, [slug, start]);
  return rows.map(r => ({ rank: writerRank(r.written_by, r.written_by_principal), last: Number(r.last) }));
}

export function appendBlock(body: string, kind: FenceKind, block: string): string {
  const sep = body === "" || body.endsWith("\n\n") ? "" : body.endsWith("\n") ? "\n" : "\n\n";
  return `${body}${sep}${kind === "facts" ? "## Facts" : "## Takes"}\n\n${block}\n`;
}

/**
 * Files a proposal for each kept row the writer wanted changed, inside the
 * page's write transaction. The same wish over the same row is one proposal: a
 * retried write finds it, and one the owner turned down is not asked again.
 */
export async function fileKeptRows(
  tx: Queryable, page: { slug: string; sourceId: string }, writer: { writtenBy: string | null; principal: string | null }, kept: readonly PendingRow[],
): Promise<KeptRow[]> {
  const out: KeptRow[] = [];
  for (const k of kept) {
    if (k.proposed === undefined) {
      out.push({ fence: k.fence, row: k.row });
      continue;
    }
    const wanted = rowHash(k.proposed);
    const before = { old: { tier: k.tier, hash: k.oldHash }, new: { tier: tierOfRank(writerRank(writer.writtenBy, writer.principal)), hash: wanted } };
    const found = await tx.query<{ id: number }>(
      // scope: upstream the page the calling write holds locked
      `SELECT id FROM trust_proposals WHERE page_slug = $1 AND fence = $2 AND row_num = $3 AND status IN ('pending', 'rejected')
          AND before_state->'old'->>'hash' = $4 AND before_state->'new'->>'hash' = $5 ORDER BY id DESC LIMIT 1`,
      [page.slug, k.fence, k.row, k.oldHash, wanted],
    );
    const id = found.rows[0]?.id ?? (await tx.query<{ id: number }>(
      // scope: upstream the page the calling write holds locked, in its own source
      `INSERT INTO trust_proposals (action, guard, source_id, page_slug, fence, row_num, proposed_row, before_state, proposer_principal)
       VALUES ($1, 'page_row', $2, $3, $4, $5, $6::text::jsonb, $7::text::jsonb, $8) RETURNING id`,
      [k.proposed === null ? "forget" : "supersede_fact", page.sourceId, page.slug, k.fence, k.row,
        k.proposed === null ? null : JSON.stringify(k.proposed), JSON.stringify(before), writer.principal],
    )).rows[0]!.id;
    out.push({ fence: k.fence, row: k.row, proposal_id: Number(id) });
  }
  return out;
}

/** What the answer says about the kept rows. */
export function keptRowsNote(kept: readonly KeptRow[]): string {
  const waits = kept.some(k => k.proposal_id !== undefined);
  return `${kept.length} fact or take row(s) written by someone more trusted stayed as they were`
    + (waits ? "; what you wrote for them waits for the brain owner's decision" : "");
}
