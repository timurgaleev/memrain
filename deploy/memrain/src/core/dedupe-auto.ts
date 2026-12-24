/**
 * Automatic merges of duplicate person pages, and the per-class counts of the
 * duplicate finder (entity-duplicates.ts). Deterministic, no model call.
 *
 * A pair is merged automatically only when nothing about it is in doubt:
 *   - two person pages of one source, alone in their group, with the same
 *     full name of two or more words (an untitled page or a first name alone
 *     never merges by itself: two namesakes may share a family address);
 *   - they share an email address or a phone number that no other person
 *     page of the source carries (a role mailbox never counts);
 *   - the group is not a conflict (one name, up to titles) and no LinkedIn,
 *     GitHub or declared id differs between them;
 *   - the pair was never recorded as different, and neither page sits in any
 *     other duplicate group (a page in two groups would join three pages on
 *     two signals).
 * The older page (first created; the slug breaks a tie) is kept and the newer
 * one folded into it through entity-merge.ts, so every automatic merge leaves
 * a merge record and `memrain dedupe undo <id>` takes it back.
 *
 * `planAutoMerges` is read-only and hashes its plan, evidence included (the
 * keys, the name and each page's revision); `applyAutoMerges` builds the plan
 * again and refuses unless the hash still matches, then merges pair by pair,
 * each in its own transaction, which works the evidence out again from the
 * current rows under the merge's locks (recheckPair). A pair that fails is
 * reported, not retried. Automatic merging judges from data alone: two
 * namesakes sharing a family address look the same, so review every pair the
 * preview lists before enabling the daemon; any merge can be undone. The `dedupe_auto` daemon runs the same
 * plan and apply without a hash; it is off until the operator enables it.
 *
 * The scan reads each person and company page once and groups them by key
 * value in memory (no pairwise comparison over all pages), so a brain of
 * many people costs one pass.
 */
import { createHash } from "node:crypto";
import type { Engine } from "./engine/interface.ts";
import type { Storage } from "./storage.ts";
import { mergePage } from "./entity-merge.ts";
import { ownerOnlyPageSlugs } from "./owner-only.ts";
import { lockAccessRules } from "./folder-rules.ts";
import {
  entityPageOf, findDuplicateGroups, readRejections, scanEntityNeighborhood, scanEntityPages, strictNameFold,
  type DuplicateClass, type DuplicateGroup, type DuplicateResult, type EntityKind, type EntityScan, type Rejection,
} from "./entity-duplicates.ts";

export const AUTO_MERGED_BY = "dedupe-auto";

export interface AutoMergePair {
  source_id: string;
  /** The page folded away (the newer one). */
  from: string;
  /** The page kept (the older one). */
  to: string;
  group: string;
  /** Key types the pair shares only between themselves: email and/or phone. */
  keys: string[];
  /** The full name both pages carry. */
  name: string;
  /** Each page's revision (updated_at) the plan read; the merge refuses another. */
  revisions: { from: string; to: string };
}

export interface AutoMergeSetAside { source_id: string; group: string; members: string[]; reason: "in_other_group" | "readers_differ" }

export interface AutoMergePlan {
  pages_scanned: number;
  truncated: boolean;
  candidates: number;
  pairs: AutoMergePair[];
  set_aside: AutoMergeSetAside[];
  plan_hash: string;
}

const UNIQUE_KEYS: ReadonlySet<string> = new Set(["email", "phone"]);

/** The keys a two-page person group shares with no other page, or null when the group may not merge by itself. */
export function autoMergeKeys(g: DuplicateGroup): string[] | null {
  if (g.kind !== "person" || g.members.length !== 2 || g.class === "conflict") return null;
  if (g.evidence.some((e) => e.veto || e.rule === "name_differs")) return null;
  const keys = g.evidence
    .filter((e) => e.rule === "shared_key" && e.key !== undefined && UNIQUE_KEYS.has(e.key) && e.other_pages === 0 && e.role_address !== true)
    .map((e) => e.key!);
  return keys.length ? [...new Set(keys)].sort() : null;
}

interface EligiblePair { g: DuplicateGroup; keys: string[]; name: string; strict: string; revisions: Record<string, string> }

/**
 * The pairs of one scan that may merge by themselves, and the ones set aside
 * because a page is in another group. Names, keys and each page's revision
 * come from the same read.
 */
function eligiblePairs(scan: EntityScan, rejections: Rejection[]): { eligible: EligiblePair[]; setAside: AutoMergeSetAside[]; result: DuplicateResult } {
  const result = findDuplicateGroups(scan, rejections, { kind: "person" });
  const membership = new Map<string, number>();
  for (const g of result.groups) for (const m of g.members) membership.set(`${g.source_id}\t${m}`, (membership.get(`${g.source_id}\t${m}`) ?? 0) + 1);
  const eligible: EligiblePair[] = [];
  const setAside: AutoMergeSetAside[] = [];
  for (const g of result.groups) {
    const keys = autoMergeKeys(g);
    if (!keys) continue;
    const [pa, pb] = g.members.map((m) => entityPageOf(scan, g.source_id, m));
    if (!pa || !pb || !fullNameMatch(pa.strict, pb.strict)) continue;
    if (g.members.some((m) => (membership.get(`${g.source_id}\t${m}`) ?? 0) > 1)) {
      setAside.push({ source_id: g.source_id, group: g.id, members: g.members, reason: "in_other_group" });
      continue;
    }
    eligible.push({ g, keys, name: pa.title, strict: pa.strict, revisions: { [pa.slug]: pa.revision ?? "", [pb.slug]: pb.revision ?? "" } });
  }
  return { eligible, setAside, result };
}

/** What an automatic run would merge now. Read-only. */
export async function planAutoMerges(engine: Engine, opts: { sourceId?: string } = {}): Promise<AutoMergePlan> {
  const sourceIds = opts.sourceId ? [opts.sourceId] : undefined;
  const scan = await scanEntityPages(engine, sourceIds ? { sourceIds } : {});
  // A truncated scan may miss a third page holding the same address: nothing is provably unique then.
  if (scan.truncated) {
    return { pages_scanned: scan.pages.length, truncated: true, candidates: 0, pairs: [], set_aside: [], plan_hash: createHash("sha256").digest("hex").slice(0, 16) };
  }
  const all = eligiblePairs(scan, await readRejections(engine, sourceIds));
  const { setAside, result } = all;
  const eligible: EligiblePair[] = [];
  for (const e of all.eligible) {
    if (await readersDiffer(engine, e.g.source_id, e.g.members[0]!, e.g.members[1]!)) setAside.push({ source_id: e.g.source_id, group: e.g.id, members: e.g.members, reason: "readers_differ" });
    else eligible.push(e);
  }
  const born = await createdAt(engine, eligible.flatMap(({ g }) => g.members.map((slug) => ({ source_id: g.source_id, slug }))));
  const pairs = eligible.map(({ g, keys, name, revisions }): AutoMergePair => {
    const [a, b] = g.members as [string, string];
    const ta = born.get(`${g.source_id}\t${a}`) ?? "";
    const tb = born.get(`${g.source_id}\t${b}`) ?? "";
    const aOlder = ta < tb || (ta === tb && a < b);
    const [from, to] = aOlder ? [b, a] : [a, b];
    return { source_id: g.source_id, from, to, group: g.id, keys, name, revisions: { from: revisions[from]!, to: revisions[to]! } };
  }).sort((x, y) => (x.source_id + "\t" + x.from).localeCompare(y.source_id + "\t" + y.from));
  const hash = createHash("sha256");
  for (const p of pairs) hash.update(`${JSON.stringify([p.source_id, p.from, p.to, p.group, p.keys, p.name, p.revisions])}\n`);
  return {
    pages_scanned: result.counts.pages_scanned, truncated: false, candidates: eligible.length + setAside.length,
    pairs, set_aside: setAside, plan_hash: hash.digest("hex").slice(0, 16),
  };
}

/**
 * Why the two pages' readers could differ, or null. A merge moves the folded
 * page's facts and links to the kept page, under the kept page's visibility:
 * a different parent folder, a rule that covers one page only, a source shared
 * with meeting participants, or a different lineage (owner-only, origins, what
 * a model read to write the page) could widen who reads them. Rules count even
 * while they are not enforced: they can be switched on later. A quarantined
 * page never reaches here: the scan reads live endpoints only (liveEndpointSql), under the merge's locks too.
 */
async function readersDiffer(engine: Engine, sourceId: string, a: string, b: string): Promise<string | null> {
  const folder = (slug: string) => slug.slice(0, Math.max(0, slug.lastIndexOf("/")));
  if (folder(a) !== folder(b)) return "the pages sit in different folders";
  const closed = await ownerOnlyPageSlugs(engine, [a, b]);
  if (closed.has(a) !== closed.has(b)) return "the pages differ in owner-only lineage";
  const r = await engine.query<{ participants: boolean; rules: boolean; origins: boolean; inputs: boolean }>(
    // scope: operator-only compares who may read the two pages of a trusted dedupe pair, never what they hold
    `WITH s(slug) AS (SELECT unnest(ARRAY[$2::text, $3::text])),
     held AS (
       SELECT s.slug,
              (SELECT array_agg(r.rule_id ORDER BY r.rule_id) FROM access_rules r
                WHERE r.source_id = $1
                  AND CASE WHEN right(r.prefix, 1) = '/' THEN starts_with(lower(s.slug), r.prefix) OR lower(s.slug) = left(r.prefix, -1)
                           ELSE lower(s.slug) = r.prefix END) AS rules,
              (SELECT array_agg(o.origin_source_id ORDER BY o.origin_source_id) FROM derived_origins o
                WHERE o.row_kind = 'page' AND o.row_id = s.slug) AS origins,
              (SELECT array_agg(f.ref_kind || ':' || f.ref_id ORDER BY f.ref_kind, f.ref_id) FROM derived_origin_refs f
                WHERE f.row_kind = 'page' AND f.row_id = s.slug) AS refs,
              memrain_model_page_unvouched(s.slug, '{}') AS unvouched
         FROM s)
     SELECT EXISTS (SELECT 1 FROM meeting_participant_sources WHERE source_id = $1) AS participants,
            x.rules IS DISTINCT FROM y.rules AS rules,
            x.origins IS DISTINCT FROM y.origins AS origins,
            (x.refs IS DISTINCT FROM y.refs OR x.unvouched <> y.unvouched)
              AND (EXISTS (SELECT 1 FROM access_rules) OR EXISTS (SELECT 1 FROM meeting_participant_sources)) AS inputs
       FROM held x, held y WHERE x.slug = $2 AND y.slug = $3`,
    [sourceId, a, b],
  );
  const d = r.rows[0]!;
  if (d.participants) return "the source is shared with meeting participants";
  if (d.rules) return "a folder rule covers one of the pages only";
  if (d.origins || d.inputs) return "the pages were built from different inputs";
  return null;
}

/** One full name of two or more words on both pages. */
export function fullNameMatch(a: string, b: string): boolean {
  return a !== "" && a === b && a.split(" ").length >= 2;
}

/**
 * The pair may still merge, checked inside the merge under its page locks by
 * working the evidence out again from the current rows of the two pages and
 * of every page that shares a key value with them: the pair is still
 * eligible on its own (the same full name, the planned keys held by
 * these two pages and no other, nothing differing, not recorded as different,
 * neither page in another group) and both pages are the revisions planned.
 * Rejections are read under the merge's page locks, which `memrain dedupe
 * reject` takes too, so a rejection committed before the merge is seen and
 * one after it waits. Null when it may; else why not.
 *
 * shortcut: a writer that commits a third holder of the address after this
 * read (its transaction began earlier) is not seen; the window is the length
 * of one merge. Upgrade to a per-source lock taken by every person-page write
 * if that matters.
 */
async function recheckPair(tx: Engine, p: AutoMergePair): Promise<string | null> {
  // The two pages and every page sharing a key value with them: all the groups they can be in.
  const scan = await scanEntityNeighborhood(tx, p.source_id, [p.from, p.to]);
  if (scan.truncated) return "too many pages share a key with these two";
  const { eligible } = eligiblePairs(scan, await readRejections(tx, [p.source_id]));
  const now = eligible.find((e) => e.g.members.length === 2 && e.g.members.includes(p.from) && e.g.members.includes(p.to));
  if (!now) return "the evidence changed since the plan: the pair no longer merges by itself";
  if (JSON.stringify(now.keys) !== JSON.stringify(p.keys) || now.strict !== strictNameFold(p.name)) return "the evidence changed since the plan";
  if (now.revisions[p.from] !== p.revisions.from || now.revisions[p.to] !== p.revisions.to) return "a page changed since the plan";
  // Held to the merge's commit: a rule or a participant share lands before the check reads it, or after the merge.
  await lockAccessRules(tx);
  return readersDiffer(tx, p.source_id, p.from, p.to);
}

async function createdAt(engine: Engine, pages: Array<{ source_id: string; slug: string }>): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  for (let i = 0; i < pages.length; i += 500) {
    const batch = pages.slice(i, i + 500);
    const r = await engine.query<{ source_id: string; slug: string; born: string }>(
      // scope: operator-only reads the creation time of the pages the trusted dedupe plan already selected
      `SELECT p.source_id, p.slug, to_char(p.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US') AS born
         FROM pages p JOIN unnest($1::text[], $2::text[]) AS x(src, slug) ON p.source_id = x.src AND p.slug = x.slug`,
      [batch.map((p) => p.source_id), batch.map((p) => p.slug)],
    );
    for (const row of r.rows) out.set(`${row.source_id}\t${row.slug}`, row.born);
  }
  return out;
}

export interface AutoMergeOutcome { source_id: string; from: string; to: string; merged: boolean; merge_id?: number; reason?: string }

export class AutoMergeError extends Error {
  constructor(readonly code: "plan_changed", message: string) {
    super(message);
  }
}

/** Merge every planned pair, stopping between pairs once `signal` aborts. With `expect`, refused unless the plan still hashes to it. */
export async function applyAutoMerges(storage: Storage, opts: { expect?: string; sourceId?: string; signal?: AbortSignal } = {}): Promise<{ plan: AutoMergePlan; outcomes: AutoMergeOutcome[] }> {
  const plan = await planAutoMerges(storage.engine(), opts.sourceId ? { sourceId: opts.sourceId } : {});
  if (opts.expect !== undefined && plan.plan_hash !== opts.expect) {
    throw new AutoMergeError("plan_changed", `the plan changed since the preview (now ${plan.plan_hash}); run the preview again`);
  }
  const outcomes: AutoMergeOutcome[] = [];
  for (const p of plan.pairs) {
    if (opts.signal?.aborted) break;
    outcomes.push(await mergeAutoPair(storage, p));
  }
  return { plan, outcomes };
}

/** Merge one planned pair, checked again under the merge's locks (recheckPair). */
export async function mergeAutoPair(storage: Storage, p: AutoMergePair): Promise<AutoMergeOutcome> {
  try {
    const r = await mergePage(storage, p.from, p.to, { source_id: p.source_id, written_by: AUTO_MERGED_BY, recheck: (tx) => recheckPair(tx, p) });
    return { source_id: p.source_id, from: p.from, to: p.to, merged: r.merged, ...(r.merge_id !== undefined ? { merge_id: r.merge_id } : {}), ...(r.reason ? { reason: r.reason } : {}) };
  } catch (e) {
    return { source_id: p.source_id, from: p.from, to: p.to, merged: false, reason: e instanceof Error ? e.message : String(e) };
  }
}

// ---- dedupe classes: counts per class and a seeded sample, read-only.

export interface DedupeClassesReport {
  pages_scanned: number;
  truncated: boolean;
  groups: number;
  by_class: Record<DuplicateClass, number>;
  by_kind: Record<EntityKind, Record<DuplicateClass, number>>;
  /** Person groups whose keys could merge by themselves (autoMergeKeys), before the name and other-group checks. */
  auto_eligible: number;
  seed: number;
  sample: Record<DuplicateClass, DuplicateGroup[]>;
}

/** A seeded pick of `n` items (mulberry32 shuffle in their given order); every item when fewer. */
export function seededPick<T>(items: readonly T[], n: number, seed: number): T[] {
  const pool = [...items];
  let t = seed >>> 0;
  const rand = () => {
    t = (t + 0x6d2b79f5) >>> 0;
    let r = Math.imul(t ^ (t >>> 15), 1 | t);
    r = (r + Math.imul(r ^ (r >>> 7), 61 | r)) ^ r;
    return ((r ^ (r >>> 14)) >>> 0) / 4294967296;
  };
  for (let i = pool.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [pool[i], pool[j]] = [pool[j]!, pool[i]!];
  }
  return pool.slice(0, n);
}

export async function dedupeClasses(engine: Engine, opts: { sourceId?: string; kind?: EntityKind; sample?: number; seed?: number } = {}): Promise<DedupeClassesReport> {
  const sourceIds = opts.sourceId ? [opts.sourceId] : undefined;
  const scan = await scanEntityPages(engine, sourceIds ? { sourceIds } : {});
  const result = findDuplicateGroups(scan, await readRejections(engine, sourceIds), opts.kind ? { kind: opts.kind } : {});
  const zero = (): Record<DuplicateClass, number> => ({ clean: 0, likely: 0, conflict: 0 });
  const byKind: Record<EntityKind, Record<DuplicateClass, number>> = { person: zero(), company: zero() };
  for (const g of result.groups) byKind[g.kind][g.class]++;
  const seed = opts.seed ?? 1;
  const n = opts.sample ?? 5;
  // Groups come sorted by class, source and id, so the pick depends on the seed alone.
  const pick = (cls: DuplicateClass) => seededPick(result.groups.filter((g) => g.class === cls), n, seed);
  return {
    pages_scanned: result.counts.pages_scanned, truncated: result.counts.truncated, groups: result.groups.length,
    by_class: result.counts.by_class, by_kind: byKind,
    auto_eligible: result.groups.filter((g) => autoMergeKeys(g) !== null).length,
    seed, sample: { clean: pick("clean"), likely: pick("likely"), conflict: pick("conflict") },
  };
}
