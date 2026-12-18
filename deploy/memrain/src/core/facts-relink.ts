/**
 * `memrain facts relink`: move facts stored under a one-word person key
 * (`people/igor`) that no page backs. Extraction no longer writes such keys
 * (facts-extract.ts unbackedEntityKey): a first name names nobody in
 * particular, so claims about different people piled up under it. A bare
 * one-word key (`memrain`, `acme`, `igor`) is never a candidate: most
 * are projects, companies or products, and nothing on the row says which are
 * people. Neither is a key that is the brain owner's first name or alias:
 * those facts are left where they are, never held. Each other such
 * live fact moves, within its own source, to:
 *   - the one page the key names, by the strict rules (a rename redirect, the
 *     one namespaced page whose basename is the name, or the one page that
 *     declares the name as an alias), and only onto a person page.
 *     Two or more candidates is ambiguous: the fact stays and is reported. No
 *     prefix or fuzzy match.
 *   - else the live page it was extracted from (its source_slug), as
 *     extraction holds such a fact now: the name goes into the claim's text
 *     (`Igor: …`) when the text does not already say it, and the fact's
 *     embedding is cleared so the cycle embeds the new text.
 * A key that names any page row, in any source, is backed and left alone.
 * Never onto the brain owner's own page (a first name in someone's mail is
 * no proof it is them), never onto a page of another source (so a fact
 * from an owner-only source stays where only the owner reads it), never when
 * the claim was withdrawn at the new key or the move would duplicate a row
 * there. Fence rows, structured rows (dimension, slot, metric) and rows in a
 * supersession or consolidation link are left as they are. Nothing is deleted.
 *
 * Preview lists the moves, the skips by reason and the per-entity counts
 * before and after, with a plan hash. `--apply --expect <hash>` locks the
 * facts table against writers, builds the plan again, refuses unless the hash
 * matches, moves exactly the planned rows, checks that the total fact count
 * and every per-entity count came out as planned, and writes a receipt
 * (fact_relink_receipts, migration 228) with each fact's old and new key and
 * text. `--undo <receipt>` puts exactly those rows back, refused unless each
 * still holds what the relink wrote.
 */
import { randomBytes } from "node:crypto";
import type { Engine } from "./engine/interface.ts";
import { previewHash } from "./preview-hash.ts";
import { normalizeAlias } from "./page-aliases.ts";
import { isClaimWithdrawn } from "./facts.ts";
import { namesWord, ownerFirstName, slugifyEntity } from "./facts-extract.ts";
import { ownerIdentity } from "./owner-identity.ts";

/** A person key of one word. */
const ONE_WORD_KEY_RE = "^people/[^/-]+$";
const LOCK_TIMEOUT = "10s";

export interface RelinkMove {
  id: number;
  source_id: string;
  from: string;
  to: string;
  fact_before: string;
  fact_after: string;
  /** True when the fact is held on the page it came from (no page backs the name). */
  held: boolean;
}

export interface EntityCount { source_id: string; entity_slug: string; before: number; after: number }

export interface RelinkPreview {
  plan_hash: string;
  moves: RelinkMove[];
  to_page: number;
  held: number;
  skipped: Record<string, number>;
  /** Keys with two or more candidate pages, and those candidates. */
  ambiguous: Array<{ source_id: string; key: string; candidates: string[]; facts: number }>;
  entities: EntityCount[];
  total_facts: number;
}

export class FactsRelinkError extends Error {
  constructor(readonly code: "expect_required" | "preview_changed" | "invariant" | "receipt_not_found" | "receipt_undone" | "undo_changed", message: string) {
    super(message);
  }
}

interface Candidate {
  id: number | string;
  source_id: string;
  entity_slug: string;
  fact: string;
  source_slug: string | null;
  source_chunk_id: string | null;
  attributed_to: string | null;
  visibility: string | null;
  fenced: boolean;
  structured: boolean;
  linked: boolean;
}

/** The pages a one-word key names within its source, by the strict rules; a `people/` key only person pages. */
async function keyTargets(engine: Engine, sourceId: string, key: string): Promise<string[]> {
  const person = key.startsWith("people/");
  const redirect = await engine.query<{ slug: string }>(
    // scope: upstream the key's own source
    `SELECT a.canonical_slug AS slug FROM slug_aliases a
       JOIN pages p ON p.slug = a.canonical_slug AND p.source_id = a.source_id AND p.deleted_at IS NULL
      WHERE a.alias_slug = $1 AND a.source_id = $2
        AND (NOT $3::boolean OR lower(btrim(p.type)) = 'person' OR p.slug LIKE 'people/%')
      ORDER BY a.id LIMIT 1`,
    [key, sourceId, person],
  );
  if (redirect.rows[0]) return [redirect.rows[0].slug];
  const name = key.split("/").pop()!;
  const r = await engine.query<{ slug: string }>(
    // scope: upstream the key's own source
    `SELECT DISTINCT p.slug FROM pages p
      WHERE p.source_id = $1 AND p.deleted_at IS NULL AND p.slug <> $2
        AND (NOT $4::boolean OR lower(btrim(p.type)) = 'person' OR p.slug LIKE 'people/%')
        AND ((p.slug LIKE '%/%' AND regexp_replace(p.slug, '^.*/', '') = $3)
             OR EXISTS (SELECT 1 FROM page_aliases pa WHERE pa.slug = p.slug AND pa.source_id = p.source_id AND pa.alias_norm = $5))
      ORDER BY p.slug LIMIT 5`,
    [sourceId, key, name, person, normalizeAlias(name)],
  );
  return r.rows.map((x) => x.slug);
}

/** The brain owner's page: a first name in someone's mail is no proof it is them. */
async function ownPages(engine: Engine): Promise<Set<string>> {
  const out = new Set<string>();
  const owner = (await ownerIdentity(engine)).entity?.slug;
  if (owner) out.add(owner);
  return out;
}

/** The first names and one-word aliases of that page, normalized: a key naming one is theirs, never held. */
async function ownNames(engine: Engine, pages: ReadonlySet<string>): Promise<Set<string>> {
  const out = new Set<string>();
  for (const slug of pages) {
    const first = ownerFirstName(slug);
    if (first) out.add(normalizeAlias(first));
  }
  if (pages.size === 0) return out;
  const r = await engine.query<{ alias_norm: string }>(
    // scope: operator-only the relink reads the owner's own page's aliases to leave the owner's names alone
    `SELECT alias_norm FROM page_aliases WHERE slug = ANY($1::text[])`, [[...pages]],
  );
  // A key is a folded slug ("emile"), an alias normalized text ("émile"): keep both forms.
  for (const row of r.rows) {
    if (/[\s/-]/.test(row.alias_norm)) continue;
    out.add(row.alias_norm);
    const folded = slugifyEntity(row.alias_norm);
    if (folded) out.add(folded);
  }
  return out;
}

function displayName(key: string): string {
  const name = key.split("/").pop()!;
  return name.charAt(0).toUpperCase() + name.slice(1);
}

async function entityCounts(engine: Engine, pairs: Array<[string, string]>): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  if (pairs.length === 0) return out;
  const r = await engine.query<{ source_id: string; entity_slug: string; n: number | string }>(
    // scope: upstream the (source, entity) pairs the plan moves facts between
    `SELECT f.source_id, f.entity_slug, count(*) AS n FROM entity_facts f
       JOIN unnest($1::text[], $2::text[]) AS k(source_id, entity_slug) ON k.source_id = f.source_id AND k.entity_slug = f.entity_slug
      GROUP BY f.source_id, f.entity_slug`,
    [pairs.map((p) => p[0]), pairs.map((p) => p[1])],
  );
  for (const row of r.rows) out.set(`${row.source_id}\u0000${row.entity_slug}`, Number(row.n));
  return out;
}

async function totalFacts(engine: Engine): Promise<number> {
  // scope: operator-only the relink's sum check counts every fact row
  const r = await engine.query<{ n: number | string }>(`SELECT count(*) AS n FROM entity_facts`);
  return Number(r.rows[0]!.n);
}

/** Per-entity counts now and after `moves`; every pair a move touches. */
async function plannedCounts(engine: Engine, moves: readonly RelinkMove[]): Promise<EntityCount[]> {
  const keys = new Map<string, [string, string]>();
  for (const m of moves) {
    keys.set(`${m.source_id}\u0000${m.from}`, [m.source_id, m.from]);
    keys.set(`${m.source_id}\u0000${m.to}`, [m.source_id, m.to]);
  }
  const before = await entityCounts(engine, [...keys.values()]);
  const delta = new Map<string, number>();
  for (const m of moves) {
    delta.set(`${m.source_id}\u0000${m.from}`, (delta.get(`${m.source_id}\u0000${m.from}`) ?? 0) - 1);
    delta.set(`${m.source_id}\u0000${m.to}`, (delta.get(`${m.source_id}\u0000${m.to}`) ?? 0) + 1);
  }
  return [...keys.entries()].map(([k, [source_id, entity_slug]]) => {
    const b = before.get(k) ?? 0;
    return { source_id, entity_slug, before: b, after: b + (delta.get(k) ?? 0) };
  }).sort((a, b) => a.source_id.localeCompare(b.source_id) || a.entity_slug.localeCompare(b.entity_slug));
}

type PlannedMove = RelinkMove & { chunk: string | null; attributed: string };

/** The planned moves whose chunk dedup key (entity, text, chunk, speaker) collides at the new key with no stored row or other move. */
async function withoutDuplicates(engine: Engine, planned: readonly PlannedMove[], skip: (reason: string) => void): Promise<RelinkMove[]> {
  const dupKey = (m: { to: string; fact_after: string; chunk: string | null; attributed: string }) => JSON.stringify([m.to, m.fact_after, m.chunk, m.attributed]);
  const seen = new Map<string, number>();
  for (const m of planned) if (m.chunk !== null) seen.set(dupKey(m), (seen.get(dupKey(m)) ?? 0) + 1);
  const moves: RelinkMove[] = [];
  for (const m of planned) {
    if (m.chunk !== null) {
      const clash = (seen.get(dupKey(m)) ?? 0) > 1 || (await engine.query(
        // scope: upstream the move's own source
        `SELECT 1 FROM entity_facts t WHERE t.source_id = $1 AND t.entity_slug = $2 AND md5(t.fact) = md5($3)
           AND t.source_chunk_id = $4 AND COALESCE(t.attributed_to, '') = $5 LIMIT 1`,
        [m.source_id, m.to, m.fact_after, m.chunk, m.attributed])).rows.length > 0;
      if (clash) { skip("duplicate_on_target"); continue; }
    }
    moves.push({ id: m.id, source_id: m.source_id, from: m.from, to: m.to, fact_before: m.fact_before, fact_after: m.fact_after, held: m.held });
  }
  return moves;
}

/** What the relink would move; changes nothing. */
export async function previewFactsRelink(engine: Engine): Promise<RelinkPreview> {
  const rows = await engine.query<Candidate>(
    // scope: operator-only the relink sweeps every source for facts on an unbacked one-word key
    `SELECT f.id, f.source_id, f.entity_slug, f.fact, f.source_slug, f.source_chunk_id, f.attributed_to, f.visibility,
            f.row_num IS NOT NULL AS fenced,
            (f.dimension IS NOT NULL OR f.slot_dimension IS NOT NULL OR f.claim_metric IS NOT NULL) AS structured,
            (f.superseded_by IS NOT NULL OR f.consolidated_into IS NOT NULL OR f.consolidated
             OR EXISTS (SELECT 1 FROM entity_facts o WHERE o.source_id = f.source_id AND (o.superseded_by = f.id OR o.consolidated_into = f.id))) AS linked
       FROM entity_facts f
      WHERE f.forgotten_at IS NULL AND f.entity_slug ~ '${ONE_WORD_KEY_RE}'
        AND NOT EXISTS (SELECT 1 FROM pages p WHERE p.slug = f.entity_slug)
      ORDER BY f.id`,
  );
  const people = await ownPages(engine);
  const names = await ownNames(engine, people);
  const skipped: Record<string, number> = {};
  const skip = (reason: string) => { skipped[reason] = (skipped[reason] ?? 0) + 1; };
  const targets = new Map<string, string[]>();
  const live = new Map<string, boolean>();
  const ambiguous = new Map<string, { source_id: string; key: string; candidates: string[]; facts: number }>();
  const planned: PlannedMove[] = [];
  for (const row of rows.rows) {
    if (row.fenced) { skip("fenced"); continue; }
    if (row.structured) { skip("structured"); continue; }
    if (row.linked) { skip("linked"); continue; }
    if (names.has(normalizeAlias(row.entity_slug.split("/").pop()))) { skip("owner_name"); continue; }
    const key = `${row.source_id}\u0000${row.entity_slug}`;
    if (!targets.has(key)) targets.set(key, await keyTargets(engine, row.source_id, row.entity_slug));
    const found = targets.get(key)!;
    if (found.length > 1) {
      const a = ambiguous.get(key) ?? { source_id: row.source_id, key: row.entity_slug, candidates: found, facts: 0 };
      a.facts++;
      ambiguous.set(key, a);
      skip("ambiguous");
      continue;
    }
    let to: string;
    let fact = row.fact;
    const held = found.length === 0;
    if (!held) {
      to = found[0]!;
    } else {
      if (row.source_slug === null || row.source_slug === row.entity_slug) { skip("no_source_page"); continue; }
      const pageKey = `${row.source_id}\u0000${row.source_slug}`;
      if (!live.has(pageKey)) {
        live.set(pageKey, (await engine.query(
          // scope: upstream the fact's own source
          `SELECT 1 FROM pages WHERE slug = $1 AND source_id = $2 AND deleted_at IS NULL`, [row.source_slug, row.source_id])).rows.length > 0);
      }
      if (!live.get(pageKey)) { skip("no_source_page"); continue; }
      to = row.source_slug;
      const name = displayName(row.entity_slug);
      if (!namesWord(fact, name)) fact = `${name}: ${fact}`;
    }
    if (people.has(to)) { skip("owner_target"); continue; }
    if (await isClaimWithdrawn(engine, { source_id: row.source_id, visibility: row.visibility, entity_slug: to, fact })) { skip("withdrawn"); continue; }
    planned.push({
      id: Number(row.id), source_id: row.source_id, from: row.entity_slug, to, fact_before: row.fact, fact_after: fact, held,
      chunk: row.source_chunk_id, attributed: row.attributed_to ?? "",
    });
  }
  const moves = await withoutDuplicates(engine, planned, skip);
  return {
    plan_hash: previewHash({ v: "facts-relink-v1", moves }),
    moves,
    to_page: moves.filter((m) => !m.held).length,
    held: moves.filter((m) => m.held).length,
    skipped,
    ambiguous: [...ambiguous.values()],
    entities: await plannedCounts(engine, moves),
    total_facts: await totalFacts(engine),
  };
}

async function lockFacts(tx: Engine): Promise<void> {
  await tx.query(`SET LOCAL lock_timeout = '${LOCK_TIMEOUT}'`);
  // Writers wait while the plan is rebuilt and applied, so the counts checked below are exactly the relink's.
  await tx.query(`LOCK TABLE entity_facts IN SHARE ROW EXCLUSIVE MODE`);
}

/** Set each named fact's key and text, only where it still holds the expected key and text; returns how many moved. */
async function moveRows(tx: Engine, rows: ReadonlyArray<{ id: number; source: string; slug: string; fact: string; expectSlug: string; expectFact: string }>): Promise<number> {
  if (rows.length === 0) return 0;
  const r = await tx.query<{ id: number }>(
    // scope: upstream the fact ids the approved plan or receipt names, each in its own source
    `UPDATE entity_facts f
        SET entity_slug = m.slug, fact = m.fact,
            embedding = CASE WHEN f.fact = m.fact THEN f.embedding ELSE NULL END
       FROM unnest($1::bigint[], $2::text[], $3::text[], $4::text[], $5::text[], $6::text[]) AS m(id, source_id, slug, fact, expect_slug, expect_fact)
      WHERE f.id = m.id AND f.source_id = m.source_id AND f.entity_slug = m.expect_slug AND f.fact = m.expect_fact
      RETURNING f.id`,
    [rows.map((m) => m.id), rows.map((m) => m.source), rows.map((m) => m.slug), rows.map((m) => m.fact), rows.map((m) => m.expectSlug), rows.map((m) => m.expectFact)],
  );
  return r.rows.length;
}

async function checkCounts(tx: Engine, total: number, planned: readonly EntityCount[]): Promise<void> {
  const now = await entityCounts(tx, planned.map((e) => [e.source_id, e.entity_slug]));
  const off = planned.filter((e) => (now.get(`${e.source_id}\u0000${e.entity_slug}`) ?? 0) !== e.after);
  if (await totalFacts(tx) !== total || off.length > 0) {
    throw new FactsRelinkError("invariant", `fact counts did not come out as planned (${off.map((e) => e.entity_slug).join(", ") || "total"}); nothing was changed`);
  }
}

/** Apply the preview `expect` names; refused, with nothing changed, if anything moved since. */
export async function applyFactsRelink(engine: Engine, expect: string, actor: string): Promise<RelinkPreview & { receipt: string | null }> {
  return applyPlan(engine, expect, actor, (tx) => previewFactsRelink(tx));
}

async function applyPlan(engine: Engine, expect: string, actor: string, build: (tx: Engine) => Promise<RelinkPreview>): Promise<RelinkPreview & { receipt: string | null }> {
  if (!/^[0-9a-f]{64}$/.test(expect)) throw new FactsRelinkError("expect_required", "give the plan_hash the preview printed (--expect <hash>)");
  return engine.transaction(async (tx) => {
    await lockFacts(tx);
    const plan = await build(tx);
    if (plan.plan_hash !== expect) throw new FactsRelinkError("preview_changed", "the facts changed since the preview; preview again");
    if (plan.moves.length === 0) return { ...plan, receipt: null };
    // The target pages stay live until commit: a delete or rename waits behind this share lock.
    const targets = [...new Set(plan.moves.map((m) => `${m.source_id}\u0000${m.to}`))].map((k) => k.split("\u0000") as [string, string]);
    const live = await tx.query<{ slug: string }>(
      // scope: upstream the target pages the approved plan names, each in its fact's source
      `SELECT p.slug FROM pages p JOIN unnest($1::text[], $2::text[]) AS t(source_id, slug) ON t.source_id = p.source_id AND t.slug = p.slug
        WHERE p.deleted_at IS NULL FOR SHARE OF p`,
      [targets.map((t) => t[0]), targets.map((t) => t[1])],
    );
    if (live.rows.length !== targets.length) throw new FactsRelinkError("preview_changed", "a target page changed during the relink; preview again");
    const moved = await moveRows(tx, plan.moves.map((m) => ({ id: m.id, source: m.source_id, slug: m.to, fact: m.fact_after, expectSlug: m.from, expectFact: m.fact_before })));
    if (moved !== plan.moves.length) throw new FactsRelinkError("preview_changed", "a planned fact changed during the relink; preview again");
    await checkCounts(tx, plan.total_facts, plan.entities);
    const receipt = `fr_${randomBytes(8).toString("hex")}`;
    await tx.query(
      `INSERT INTO fact_relink_receipts (id, plan_hash, moves, actor) VALUES ($1, $2, $3::text::jsonb, $4)`,
      [receipt, plan.plan_hash, JSON.stringify(plan.moves), actor],
    );
    return { ...plan, receipt };
  });
}

/** Put back exactly what receipt `id` moved; refused, with nothing changed, unless every row still holds what the relink wrote. */
export async function undoFactsRelink(engine: Engine, id: string): Promise<{ receipt: string; restored: number; entities: EntityCount[] }> {
  return engine.transaction(async (tx) => {
    await lockFacts(tx);
    const r = await tx.query<{ moves: RelinkMove[] | string; state: string }>(
      `SELECT moves, state FROM fact_relink_receipts WHERE id = $1 FOR UPDATE`, [id],
    );
    const row = r.rows[0];
    if (!row) throw new FactsRelinkError("receipt_not_found", `no relink receipt ${id}`);
    if (row.state !== "applied") throw new FactsRelinkError("receipt_undone", `relink receipt ${id} was already undone`);
    const moves = (typeof row.moves === "string" ? JSON.parse(row.moves) : row.moves) as RelinkMove[];
    const linked = await tx.query<{ id: number }>(
      // scope: upstream the fact ids the receipt names
      `SELECT f.id FROM entity_facts f WHERE f.id = ANY($1::bigint[])
          AND (f.superseded_by IS NOT NULL OR f.consolidated_into IS NOT NULL OR f.consolidated
               OR EXISTS (SELECT 1 FROM entity_facts o WHERE o.superseded_by = f.id OR o.consolidated_into = f.id))`,
      [moves.map((m) => m.id)],
    );
    if (linked.rows.length > 0) {
      throw new FactsRelinkError("undo_changed", `${linked.rows.length} of the receipt's facts were superseded or consolidated since the relink; nothing was undone`);
    }
    // The withdrawal trigger fires on insert only: a claim withdrawn at its old key since the relink stays withdrawn.
    // Forgotten rows are checked too: a purge restore can make them live again.
    const live = await tx.query<{ id: number | string; visibility: string | null }>(
      // scope: upstream the fact ids the receipt names
      `SELECT id, visibility FROM entity_facts WHERE id = ANY($1::bigint[])`, [moves.map((m) => m.id)],
    );
    const visibility = new Map(live.rows.map((row) => [Number(row.id), row.visibility]));
    for (const m of moves) {
      if (!visibility.has(m.id)) continue;
      if (await isClaimWithdrawn(tx, { source_id: m.source_id, visibility: visibility.get(m.id)!, entity_slug: m.from, fact: m.fact_before })) {
        throw new FactsRelinkError("undo_changed", `fact #${m.id} was withdrawn at ${m.from} since the relink; nothing was undone`);
      }
    }
    const reverse = moves.map((m) => ({ ...m, from: m.to, to: m.from, fact_before: m.fact_after, fact_after: m.fact_before }));
    const entities = await plannedCounts(tx, reverse);
    const total = await totalFacts(tx);
    const restored = await moveRows(tx, moves.map((m) => ({ id: m.id, source: m.source_id, slug: m.from, fact: m.fact_before, expectSlug: m.to, expectFact: m.fact_after })));
    if (restored !== moves.length) throw new FactsRelinkError("undo_changed", `${moves.length - restored} of the receipt's facts changed or are gone since the relink; nothing was undone`);
    await checkCounts(tx, total, entities);
    await tx.query(`UPDATE fact_relink_receipts SET state = 'undone', undone_at = now() WHERE id = $1`, [id]);
    return { receipt: id, restored, entities };
  });
}
