/**
 * `memrain dedupe` — duplicate person and company pages (core/entity-duplicates.ts).
 *
 *   memrain dedupe [--preview] [--json] [--source ID] [--kind person|company] [--id-field F,G]
 *       read-only: groups of pages that share a key, with a class and the key
 *       types that make the case (never their values)
 *   memrain dedupe reject <a> <b> [--source ID]
 *       record that the two pages are different; the pair is never proposed again
 *   memrain dedupe confirm <a> <b> --group ID [--source ID] [--id-field F,G]
 *       fold <a> into <b> with entity-merge (`memrain merge <a> <b>`), but only
 *       for a pair that shares a key directly, is not a conflict, was not
 *       rejected, and sits in the preview group named. The group id covers the
 *       declared id fields read, so confirm must pass the preview's --id-field:
 *       a veto from a custom id field cannot vanish between the two
 *   memrain dedupe classes [--source ID] [--kind K] [--sample N] [--seed S] [--json]
 *       read-only: groups per class and kind, how many an automatic run could
 *       merge, and a seeded sample of each class (the same seed, the same pick)
 *   memrain dedupe auto [--source ID] [--json]
 *   memrain dedupe auto --apply --expect <hash> [--source ID] [--json]
 *       the person pairs an automatic merge proves (core/dedupe-auto.ts): the
 *       preview counts them and prints a plan hash; --apply merges them only
 *       while the plan still hashes to it
 *   memrain dedupe merges [--source ID] [--json]
 *       the merges still in place, newest first, with their record ids
 *   memrain dedupe undo <merge id>
 *       put both pages back exactly as before that merge, or refuse (and
 *       change nothing) when a later write changed what it moved
 *
 * Nothing is merged without `confirm` or `auto --apply` (or the dedupe_auto
 * daemon, off until enabled); every merge is recorded and can be undone. A trusted local CLI only: no MCP
 * operation reads the finder, since it walks every source it is given.
 */
import { loadConfig } from "../core/config.ts";
import { Storage } from "../core/storage.ts";
import { mergePage, undoMergeRecord } from "../core/entity-merge.ts";
import { lockPageSlugs } from "../core/pages.ts";
import { listMergeRecords } from "../core/entity-merge-record.ts";
import { applyAutoMerges, AutoMergeError, dedupeClasses, planAutoMerges } from "../core/dedupe-auto.ts";
import {
  classifyGroup,
  entityPageOf,
  findDuplicateGroups,
  isRejectedPair,
  readRejections,
  recordRejection,
  scanEntityPages,
  type DuplicateEvidence,
  type DuplicateResult,
  type EntityKind,
  type EntityPage,
  type EntityScan,
  DEFAULT_ID_FIELDS,
} from "../core/entity-duplicates.ts";
import { withStorage } from "./with-storage.ts";

export interface DedupeOptions {
  sub: string;
  args: string[];
  json?: boolean;
  /** `--preview`: the default; refused next to reject or confirm. */
  preview?: boolean;
  sourceId?: string;
  kind?: string;
  idFields?: string;
  /** confirm: the preview group the pair was listed in. */
  group?: string;
  /** auto: merge the plan (with `expect`). */
  apply?: boolean;
  expect?: string;
  /** classes: groups sampled per class, and the sample's seed. */
  sample?: string;
  seed?: string;
  configPath?: string;
}

const USAGE = "usage: memrain dedupe [--preview] [--json] [--source ID] [--kind person|company] [--id-field F,G] | reject <a> <b> [--source ID] | confirm <a> <b> --group ID [--source ID] [--id-field F,G] | classes [--sample N] [--seed S] | auto [--apply --expect HASH] | merges | undo <merge id>";

function nonNegativeInt(raw: string | undefined, flag: string): number | undefined {
  if (raw === undefined) return undefined;
  if (!/^\d{1,9}$/.test(raw)) throw new Error(`memrain dedupe: ${flag} must be a whole number, got ${raw}`);
  return Number(raw);
}

function evidenceText(e: DuplicateEvidence): string {
  const parts: string[] = [e.rule.replace("_", " ")];
  if (e.key) parts.push(e.key === "declared_id" ? `id ${e.field}` : e.key);
  if (e.role_address) parts.push("(role address)");
  if (e.other_pages) parts.push(`(also on ${e.other_pages} other page(s))`);
  if (e.veto) parts.push("(veto: if they are one entity, correct the wrong id on one page)");
  return parts.join(" ");
}

export function renderPreview(result: DuplicateResult): string {
  const c = result.counts;
  const lines = [
    `${result.groups.length} group(s): ${c.by_class.clean} clean, ${c.by_class.likely} likely, ${c.by_class.conflict} conflict; ` +
      `${c.pages_scanned} page(s) read${c.truncated ? " (scan truncated)" : ""}, ${c.crowded_key_values} crowded key value(s) ignored`,
  ];
  for (const g of result.groups) {
    lines.push("", `${g.class.toUpperCase()}  ${g.kind}  ${g.source_id}: ${g.members.join("  ")}  (${g.id})`);
    for (const e of g.evidence) lines.push(`    ${evidenceText(e)}`);
  }
  if (result.groups.length) {
    const extra = result.id_fields.filter((f) => !DEFAULT_ID_FIELDS.includes(f));
    const flags = extra.length ? ` --id-field ${extra.join(",")}` : "";
    lines.push("", `Nothing was changed. memrain dedupe confirm <a> <b> --group <id>${flags} folds a into b; memrain dedupe reject <a> <b> keeps them apart.`);
  }
  return lines.join("\n");
}

function parseKind(kind: string | undefined): EntityKind | undefined {
  if (kind === undefined) return undefined;
  if (kind === "person" || kind === "company") return kind;
  throw new Error(`memrain dedupe: --kind must be person or company, got ${kind}`);
}

export async function runDedupe(opts: DedupeOptions): Promise<number> {
  const kind = parseKind(opts.kind);
  const idFields = (opts.idFields ?? "").split(",").map((f) => f.trim()).filter(Boolean);
  const storage = new Storage(loadConfig(opts.configPath));
  return withStorage(storage, async () => {
    const engine = storage.engine();
    const sub = opts.sub === "" || opts.sub === "preview" ? "preview" : opts.sub;
    if (sub === "preview") {
      if (opts.args.length) {
        console.error(USAGE);
        return 1;
      }
      const sourceIds = opts.sourceId ? [opts.sourceId] : undefined;
      const scan = await scanEntityPages(engine, { ...(sourceIds ? { sourceIds } : {}), idFields });
      const result = findDuplicateGroups(scan, await readRejections(engine, sourceIds), kind ? { kind } : {});
      console.log(opts.json ? JSON.stringify(result, null, 2) : renderPreview(result));
      return 0;
    }
    if (sub === "classes" || sub === "auto" || sub === "merges" || sub === "undo") {
      if (opts.preview || (sub !== "undo" && opts.args.length) || (sub !== "auto" && (opts.apply || opts.expect !== undefined))) {
        console.error(USAGE);
        return 1;
      }
      return runRecordSub(storage, sub, opts, kind);
    }
    if ((sub !== "reject" && sub !== "confirm") || opts.preview || opts.apply || opts.expect !== undefined) {
      console.error(USAGE);
      return 1;
    }
    const [a, b] = opts.args;
    if (!a || !b || opts.args.length !== 2 || a === b) {
      console.error(`memrain dedupe ${sub}: two different page slugs are required`);
      return 1;
    }
    const sourceId = opts.sourceId ?? "default";
    const outcome = sub === "reject"
      ? await rejectDuplicatePair(storage, sourceId, a, b, idFields)
      : await confirmDuplicatePair(storage, sourceId, a, b, idFields, opts.group ?? "");
    if (!outcome.ok) {
      console.error(`memrain dedupe ${sub}: ${outcome.error}`);
      for (const e of outcome.evidence ?? []) console.error(`    ${evidenceText(e)}`);
      return 1;
    }
    if (sub === "reject") {
      console.log(opts.json ? JSON.stringify({ ok: true, rejected: [a, b], source_id: sourceId })
        : `Recorded: ${a} and ${b} are different. The pair will not be proposed again.`);
    } else {
      console.log(JSON.stringify(outcome.result, null, 2));
    }
    return 0;
  });
}

async function runRecordSub(storage: Storage, sub: "classes" | "auto" | "merges" | "undo", opts: DedupeOptions, kind: EntityKind | undefined): Promise<number> {
  const engine = storage.engine();
  const out = (v: unknown, text: string) => console.log(opts.json ? JSON.stringify(v, null, 2) : text);
  if (sub === "classes") {
    const sample = nonNegativeInt(opts.sample, "--sample");
    const seed = nonNegativeInt(opts.seed, "--seed");
    const r = await dedupeClasses(engine, { ...(opts.sourceId ? { sourceId: opts.sourceId } : {}), ...(kind ? { kind } : {}), ...(sample !== undefined ? { sample } : {}), ...(seed !== undefined ? { seed } : {}) });
    const lines = [
      `${r.groups} group(s) over ${r.pages_scanned} page(s)${r.truncated ? " (scan truncated)" : ""}: ${r.by_class.clean} clean, ${r.by_class.likely} likely, ${r.by_class.conflict} conflict`,
      `  person: ${r.by_kind.person.clean} clean, ${r.by_kind.person.likely} likely, ${r.by_kind.person.conflict} conflict; company: ${r.by_kind.company.clean} clean, ${r.by_kind.company.likely} likely, ${r.by_kind.company.conflict} conflict`,
      `  an automatic run could merge ${r.auto_eligible} person pair(s) (memrain dedupe auto shows which)`,
      `sample (seed ${r.seed}):`,
    ];
    for (const cls of ["clean", "likely", "conflict"] as const) {
      for (const g of r.sample[cls]) lines.push(`  ${cls.toUpperCase()}  ${g.kind}  ${g.source_id}: ${g.members.join("  ")}  (${g.id})`);
    }
    out(r, lines.join("\n"));
    return 0;
  }
  if (sub === "auto") {
    const scope = opts.sourceId ? { sourceId: opts.sourceId } : {};
    if (!opts.apply) {
      if (opts.expect !== undefined) {
        console.error("memrain dedupe auto: --expect goes with --apply");
        return 1;
      }
      const plan = await planAutoMerges(engine, scope);
      const lines = [
        `would merge ${plan.pairs.length} pair(s) of person pages (${plan.pairs.length} page(s) folded away), ${plan.set_aside.length} set aside (a page in another group); ${plan.pages_scanned} page(s) read${plan.truncated ? " (scan truncated)" : ""}`,
        ...plan.pairs.map((p) => `  ${p.source_id}: ${p.from} -> ${p.to}  "${p.name}", only these two carry the ${p.keys.join(" and ")}`),
        `plan_hash ${plan.plan_hash}`,
      ];
      if (plan.pairs.length) {
        lines.push("Review every pair above: two people with one name who share a family address or phone look the same to this check.");
        lines.push(`apply with: memrain dedupe auto --apply --expect ${plan.plan_hash}${opts.sourceId ? ` --source ${opts.sourceId}` : ""}`);
      }
      lines.push("The dedupe_auto daemon merges such pairs daily without asking; enable it only after reviewing a preview (memrain daemons enable dedupe_auto).");
      out({ ok: true, preview: true, ...plan }, lines.join("\n"));
      return 0;
    }
    if (!opts.expect) {
      console.error("memrain dedupe auto --apply: --expect <plan hash> from the preview is required");
      return 1;
    }
    try {
      const { plan, outcomes } = await applyAutoMerges(storage, { ...scope, expect: opts.expect });
      const merged = outcomes.filter((o) => o.merged);
      const lines = [`merged ${merged.length} of ${plan.pairs.length} planned pair(s)`];
      for (const o of outcomes) lines.push(o.merged ? `  merge ${o.merge_id}: ${o.from} -> ${o.to}` : `  left: ${o.from} -> ${o.to} (${o.reason ?? "refused"})`);
      if (merged.length) lines.push("undo any one with: memrain dedupe undo <merge id>");
      out({ ok: true, plan_hash: plan.plan_hash, outcomes }, lines.join("\n"));
      return outcomes.length === merged.length ? 0 : 1;
    } catch (e) {
      if (!(e instanceof AutoMergeError)) throw e;
      out({ ok: false, error: e.code, message: e.message }, `memrain dedupe auto: ${e.message}`);
      return 1;
    }
  }
  if (sub === "merges") {
    const rows = await listMergeRecords(engine, opts.sourceId);
    out(rows, rows.length ? rows.map((r) => `${r.id}  ${r.merged_at}  ${r.source_id}: ${r.from_slug} -> ${r.to_slug}  (${r.rows} row(s), by ${r.merged_by ?? "unknown"})`).join("\n") : "no merges in place");
    return 0;
  }
  const raw = opts.args[0];
  if (opts.args.length !== 1 || !raw || !/^\d{1,18}$/.test(raw)) {
    console.error("memrain dedupe undo: one merge id is required (memrain dedupe merges lists them)");
    return 1;
  }
  const r = await undoMergeRecord(storage, Number(raw), { undone_by: "dedupe-undo" });
  if (r.status === "refused") {
    const drift = r.drift ? ` (${Object.entries(r.drift).map(([t, n]) => `${t}: ${n}`).join(", ")})` : "";
    if (opts.json) console.log(JSON.stringify({ ok: false, ...r }, null, 2));
    else console.error(`memrain dedupe undo: nothing changed: ${r.reason}${drift}`);
    return 1;
  }
  out({ ok: true, ...r }, `undone merge ${r.id}: ${r.from_slug} is back, ${r.rows} row(s) restored`);
  return 0;
}

export type PairOutcome =
  | { ok: true; result?: Record<string, unknown> }
  | { ok: false; error: string; evidence?: DuplicateEvidence[] };

type PairPages = { error: string } | { scan: EntityScan; pa: EntityPage; pb: EntityPage };

async function pairPages(storage: Storage, sourceId: string, a: string, b: string, idFields: string[]): Promise<PairPages> {
  const scan = await scanEntityPages(storage.engine(), { sourceIds: [sourceId], idFields });
  const pa = entityPageOf(scan, sourceId, a);
  const pb = entityPageOf(scan, sourceId, b);
  if (!pa || !pb) return { error: `${!pa ? a : b} is not a live person or company page in source ${sourceId}` };
  if (pa.kind !== pb.kind) return { error: `${a} is a ${pa.kind} and ${b} is a ${pb.kind}` };
  return { scan, pa, pb };
}

/** Record that two pages of one source are different entities. */
export async function rejectDuplicatePair(storage: Storage, sourceId: string, a: string, b: string, idFields: string[] = []): Promise<PairOutcome> {
  if (a === b) return { ok: false, error: "two different page slugs are required" };
  const pair = await pairPages(storage, sourceId, a, b, idFields);
  if ("error" in pair) return { ok: false, error: pair.error };
  // Under the page locks a merge takes, in its order: a merge that rechecks the pair waits for this, or this for it.
  await storage.engine().transaction(async (tx) => {
    await lockPageSlugs(tx, a, b);
    await recordRejection(tx, pair.pa, pair.pb, "operator");
  });
  return { ok: true };
}

/**
 * Fold `a` into `b` with entity-merge, only for a pair that shares a key
 * directly, is not a conflict and was not recorded as different.
 */
export async function confirmDuplicatePair(storage: Storage, sourceId: string, a: string, b: string, idFields: string[], groupId: string): Promise<PairOutcome> {
  if (a === b) return { ok: false, error: "two different page slugs are required" };
  if (!groupId) return { ok: false, error: "--group <id> is required: the id of the preview group that lists both pages" };
  const pair = await pairPages(storage, sourceId, a, b, idFields);
  if ("error" in pair) return { ok: false, error: pair.error };
  const rejections = await readRejections(storage.engine(), [sourceId]);
  if (isRejectedPair(rejections, pair.pa, pair.pb)) {
    return { ok: false, error: `${a} and ${b} were recorded as different; nothing merged (memrain merge folds them regardless)` };
  }
  const group = findDuplicateGroups(pair.scan, rejections).groups.find((g) => g.id === groupId);
  if (!group || !group.members.includes(a) || !group.members.includes(b)) {
    return { ok: false, error: `no current preview group ${groupId} lists both pages with these id fields; run a fresh preview and confirm with the same --id-field; nothing merged` };
  }
  const verdict = classifyGroup([pair.pa, pair.pb], pair.scan.carriers);
  if (verdict.shared === 0 || verdict.cls === "conflict") {
    return { ok: false, error: `${a} and ${b} ${verdict.shared === 0 ? "share no key" : "are a conflict"}; nothing merged`, evidence: verdict.evidence };
  }
  const merged = await mergePage(storage, a, b, { source_id: sourceId, written_by: "dedupe-confirm" });
  if (!merged.merged) return { ok: false, error: merged.reason ?? "merge refused" };
  return { ok: true, result: { ok: true, class: verdict.cls, evidence: verdict.evidence, ...merged } };
}
