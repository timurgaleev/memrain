/**
 * `memrain facts relink [--preview] [--json]`                 preview
 * `memrain facts relink --apply --expect <hash> [--json]`     apply, prints the receipt id
 * `memrain facts relink --undo <receipt> [--json]`            put exactly those facts back
 * `memrain facts types --preview [--json]`
 *     read-only: what typed facts (MEMRAIN_FACT_TYPES=1) would make of the
 *     stored facts (core/fact-types-preview.ts); there is no apply
 *
 * Move facts stored under a one-word key no page backs (`people/igor`) to the
 * one page the key names, or hold them on the page they came from
 * (core/facts-relink.ts). The preview prints the moves by kind, the skips by
 * reason, the keys with several candidate pages, and the fact count of every
 * entity a move touches before and after; the total stays the same. Nothing
 * is deleted. Trusted local CLI only.
 */
import { Storage } from "../core/storage.ts";
import { loadConfig } from "../core/config.ts";
import { applyFactsRelink, FactsRelinkError, previewFactsRelink, undoFactsRelink, type RelinkPreview } from "../core/facts-relink.ts";
import { previewFactTypes, type FactTypesPreview } from "../core/fact-types-preview.ts";
import { withStorage } from "./with-storage.ts";

export interface FactsOptions {
  sub?: string;
  preview?: boolean;
  apply?: boolean;
  expect?: string;
  undo?: string;
  json?: boolean;
  configPath?: string;
  storage?: Storage;
}

const USAGE = "usage: memrain facts relink [--preview] | --apply --expect <hash> | --undo <receipt> [--json]\n"
  + "       memrain facts types --preview [--json]";

function show(p: RelinkPreview, receipt: string | null | undefined): void {
  const done = receipt !== undefined;
  console.log(`${done ? "moved" : "would move"} ${p.moves.length} fact(s): ${p.to_page} onto the page their key names, ${p.held} held on the page they came from`);
  const skips = Object.entries(p.skipped).sort(([a], [b]) => a.localeCompare(b));
  if (skips.length) console.log(`  left as they are: ${skips.map(([r, n]) => `${r} ${n}`).join(", ")}`);
  for (const a of p.ambiguous) console.log(`  ambiguous: ${a.source_id}/${a.key} (${a.facts} fact(s)) could be ${a.candidates.join(", ")}`);
  console.log(`  fact count per entity (total ${p.total_facts}, unchanged):`);
  for (const e of p.entities) console.log(`    ${e.source_id}\t${e.entity_slug}\t${e.before} -> ${e.after}`);
  if (!done) {
    console.log(`plan_hash ${p.plan_hash}`);
    if (p.moves.length > 0) {
      console.log(`apply with: memrain facts relink --apply --expect ${p.plan_hash}`);
    }
  } else if (receipt) {
    console.log(`receipt ${receipt}; undo with: memrain facts relink --undo ${receipt}`);
  }
}

function showTypes(p: FactTypesPreview): void {
  console.log(`typed facts preview (read-only; MEMRAIN_FACT_TYPES is ${p.enabled ? "on" : "off"} here; only new extractions get typed)`);
  console.log(`  facts scanned ${p.facts_scanned}, untyped facts the typed tagger would read ${p.eligible}, cued more than one slot ${p.ambiguous}`);
  console.log("  per type (stored slot / cued untyped fact):");
  for (const [type, c] of Object.entries(p.types)) console.log(`    ${type.padEnd(13)}${String(c.stored).padStart(7)} /${String(c.cue).padStart(7)}`);
  const h = p.history;
  console.log(`  slot history: ${h.slot_facts} slot facts; ended now ${h.ended_now}, under the typed cue ${h.ended_typed}`);
  console.log(`    would get a history link ${h.newly_linked}, would lose one ${h.unlinked}; slots with a history ${h.histories_now} -> ${h.histories_typed}`);
  console.log(`  top ${p.entities.length} entities:`);
  for (const e of p.entities) console.log(`    ${e.source_id}\t${e.entity_slug}\t${e.page_type ?? "-"}\t${e.total}\t${Object.entries(e.types).map(([t, n]) => `${t} ${n}`).join(", ")}`);
  console.log(`  sample of ${p.sample.length}:`);
  for (const s of p.sample) console.log(`    #${s.id}\t${s.type}\t${s.method}\t${s.source_id}/${s.entity_slug}\t${JSON.stringify(s.fact)}`);
}

export async function runFacts(opts: FactsOptions): Promise<number> {
  if (opts.sub === "types") {
    if (opts.preview !== true || opts.apply === true || opts.expect !== undefined || opts.undo !== undefined) {
      console.error("memrain facts types: only --preview [--json]; nothing is written");
      return 2;
    }
    const storage = opts.storage ?? new Storage(loadConfig(opts.configPath));
    // No migration and no seed writes: the preview reads the schema as it is.
    return await withStorage(storage, async () => {
      const p = await previewFactTypes(storage.engine());
      if (opts.json) console.log(JSON.stringify({ ok: true, preview: true, ...p }));
      else showTypes(p);
      return 0;
    }, { owned: !opts.storage, migrate: false });
  }
  if (opts.sub !== "relink") {
    console.error(USAGE);
    return 2;
  }
  if ((opts.apply === true && opts.undo !== undefined) || (opts.apply !== true && opts.expect !== undefined)) {
    console.error(`memrain facts relink: ${opts.undo !== undefined ? "--undo stands alone" : "--expect goes with --apply"}`);
    return 2;
  }
  if (opts.undo === "") {
    console.error("memrain facts relink: --undo needs the receipt id the apply printed");
    return 2;
  }
  const storage = opts.storage ?? new Storage(loadConfig(opts.configPath));
  try {
    return await withStorage(storage, async () => {
      const engine = storage.engine();
      if (opts.undo !== undefined) {
        const r = await undoFactsRelink(engine, opts.undo);
        if (opts.json) console.log(JSON.stringify({ ok: true, undone: true, ...r }));
        else {
          console.log(`put back ${r.restored} fact(s) from ${r.receipt}`);
          for (const e of r.entities) console.log(`    ${e.source_id}\t${e.entity_slug}\t${e.before} -> ${e.after}`);
        }
        return 0;
      }
      if (opts.apply !== true) {
        const p = await previewFactsRelink(engine);
        if (opts.json) console.log(JSON.stringify({ ok: true, preview: true, ...p }));
        else show(p, undefined);
        return 0;
      }
      const r = await applyFactsRelink(engine, opts.expect ?? "", "cli");
      if (opts.json) console.log(JSON.stringify({ ok: true, applied: true, ...r }));
      else show(r, r.receipt);
      return 0;
    }, { owned: opts.storage === undefined });
  } catch (e) {
    if (!(e instanceof FactsRelinkError)) throw e;
    if (opts.json) console.log(JSON.stringify({ ok: false, error: e.code, message: e.message }));
    else console.error(`memrain facts ${opts.sub}: ${e.message}`);
    return 1;
  }
}
