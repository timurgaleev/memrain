/**
 * `memrain connectors tiers [--preview] [--json]`                preview
 * `memrain connectors tiers --apply --expect <hash> [--json]`    restamp
 *
 * The preview is read-only: per model-reading phase, how many stored pages it
 * leaves out because they opt out of model reads (core/model-read-preview.ts),
 * the mail pages per tier, and the restamp plan (core/mail-tier-restamp.ts)
 * with its hash. `--apply --expect <hash>` re-marks the planned mail pages,
 * refused unless a fresh plan hashes the same. No provider fetch, no model
 * call, nothing extracted again. Trusted local CLI only.
 */
import { Storage } from "../core/storage.ts";
import { loadConfig } from "../core/config.ts";
import { applyTierRestamp, previewTierRestamp, TierRestampError, type RestampPreview } from "../core/mail-tier-restamp.ts";
import { previewModelReads, type ModelReadPreview } from "../core/model-read-preview.ts";
import { withStorage } from "./with-storage.ts";

export interface ConnectorsTiersOptions {
  apply?: boolean;
  expect?: string;
  json?: boolean;
  configPath?: string;
  storage?: Storage;
  env?: NodeJS.ProcessEnv;
}

function showPhases(p: ModelReadPreview): void {
  console.log("pages each model-reading phase leaves out (opted out of model reads):");
  for (const ph of p.phases) {
    console.log(`  ${ph.phase}\t${ph.on ? "on" : "off"} (${ph.switch})\t${ph.skipped}`);
    for (const s of ph.by_source) console.log(`    ${s.source_id}\t${s.reason}\t${s.pages}`);
  }
  console.log("mail pages per tier:");
  for (const t of p.mail_tiers) console.log(`  ${t.source_id}\t${t.tier}\t${t.pages}`);
}

function showRestamp(r: RestampPreview, applied: number | null): void {
  console.log(`${applied === null ? "restamp would re-mark" : "re-marked"} ${applied ?? r.changes} mail page(s); ${r.skipped} skipped`
    + (r.private_senders_set ? "" : " (MEMRAIN_CONNECTOR_PRIVATE_SENDERS is not set)"));
  for (const g of r.groups) {
    const fmt = (m: Record<string, number>) => Object.entries(m).sort(([a], [b]) => a.localeCompare(b)).map(([k, n]) => `${k} ${n}`).join(", ");
    console.log(`  ${g.source_id}${Object.keys(g.changes).length ? `\t${fmt(g.changes)}` : ""}${Object.keys(g.skipped).length ? `\tskipped: ${fmt(g.skipped)}` : ""}`);
  }
  if (applied === null) {
    for (const s of r.sample) console.log(`  e.g. ${s}`);
    console.log(`plan_hash ${r.plan_hash}`);
    if (r.changes > 0) console.log(`apply with: memrain connectors tiers --apply --expect ${r.plan_hash}`);
  }
}

export async function runConnectorsTiers(opts: ConnectorsTiersOptions): Promise<number> {
  if (opts.apply !== true && opts.expect !== undefined) {
    console.error("memrain connectors tiers: --expect goes with --apply");
    return 2;
  }
  const storage = opts.storage ?? new Storage(loadConfig(opts.configPath));
  const env = opts.env ?? process.env;
  try {
    return await withStorage(storage, async () => {
      const engine = storage.engine();
      if (opts.apply !== true) {
        const phases = await previewModelReads(engine, env);
        const restamp = await previewTierRestamp(engine, env);
        const { items: _items, ...summary } = restamp;
        if (opts.json) console.log(JSON.stringify({ ok: true, preview: true, ...phases, restamp: summary }));
        else {
          showPhases(phases);
          showRestamp(restamp, null);
        }
        return 0;
      }
      const r = await applyTierRestamp(engine, opts.expect ?? "", env);
      const { items: _items, ...summary } = r;
      if (opts.json) console.log(JSON.stringify({ ok: true, restamp: summary }));
      else showRestamp(r, r.applied);
      return 0;
    }, { owned: opts.storage === undefined });
  } catch (e) {
    if (!(e instanceof TierRestampError)) throw e;
    if (opts.json) console.log(JSON.stringify({ ok: false, error: e.code, message: e.message }));
    else console.error(`memrain connectors tiers: ${e.message}`);
    return 1;
  }
}
