/**
 * `memrain pages versions prune --keep N [--before DATE] [--json]`                          preview
 * `memrain pages versions prune --keep N [--before DATE] --apply --expect <hash> --export F` apply
 * `memrain pages versions restore --from F [--json]`                                        undo
 *
 * Owner-run version history pruning (core/page-version-prune.ts). The preview
 * counts the versions and bytes the keep rule would delete, per page, with
 * the plan hash; nothing changes until `--apply` with that hash and an export
 * file, which receives every deleted version first and is the undo. A
 * database snapshot is extra, not the undo. Trusted local CLI only.
 */
import { Storage } from "../core/storage.ts";
import { loadConfig } from "../core/config.ts";
import {
  applyVersionPrune,
  planVersionPrune,
  restoreVersionPrune,
  VersionPruneError,
  type VersionPrunePlan,
} from "../core/page-version-prune.ts";
import { withStorage } from "./with-storage.ts";

export interface PageVersionsOptions {
  sub?: string;
  keep?: number;
  before?: string;
  apply?: boolean;
  expect?: string;
  exportPath?: string;
  from?: string;
  json?: boolean;
  configPath?: string;
  storage?: Storage;
}

const USAGE = "usage: memrain pages versions prune --keep N [--before DATE] [--apply --expect HASH --export FILE] [--json]\n"
  + "       memrain pages versions restore --from FILE [--json]";

function show(p: Omit<VersionPrunePlan, "rows">, rule: string, applied: boolean): void {
  const verb = applied ? "deleted" : "would delete";
  console.log(`${verb} ${p.totals.versions} version(s), ${p.totals.bytes} bytes, from ${p.totals.pages} page(s)`);
  for (const page of p.pages) console.log(`  ${page.slug}: ${page.versions} version(s), ${page.bytes} bytes`);
  if (p.left_out !== null) {
    const days = Math.floor((Date.now() - new Date(p.left_out.oldest_at).getTime()) / 86_400_000);
    console.log(`${p.left_out.pages} page(s) left out: ${p.left_out.jobs} sent text(s) wait for them, the oldest for ${days < 1 ? "less than a day" : `${days} day(s)`} (${p.left_out.oldest_job})`);
    console.log(`  see them: ${p.left_out.list}`);
    console.log(`  see the oldest: ${p.left_out.show}`);
    console.log(`  give one up: ${p.left_out.cancel}; its text is then not written, unless it was saved already`);
  }
  if (applied) return;
  console.log(`plan_hash ${p.plan_hash}`);
  if (p.totals.versions > 0) {
    console.log(`apply with: memrain pages versions prune ${rule} --apply --expect ${p.plan_hash} --export <new file>`);
    console.log("the export receives every deleted version first and is the undo (memrain pages versions restore --from <file>)");
  }
}

export async function runPageVersions(opts: PageVersionsOptions): Promise<number> {
  if (opts.sub !== "prune" && opts.sub !== "restore") {
    console.error(USAGE);
    return 2;
  }
  if (opts.sub === "restore" && !opts.from) {
    console.error("memrain pages versions restore: --from FILE is required");
    return 2;
  }
  if (opts.apply !== true && (opts.expect !== undefined || opts.exportPath !== undefined)) {
    console.error("memrain pages versions prune: --expect and --export go with --apply");
    return 2;
  }
  const rule = { ...(opts.keep !== undefined ? { keep: opts.keep } : {}), ...(opts.before !== undefined ? { before: opts.before } : {}) };
  const ruleText = [opts.keep !== undefined ? `--keep ${opts.keep}` : "", opts.before !== undefined ? `--before ${opts.before}` : ""].filter(Boolean).join(" ");
  const storage = opts.storage ?? new Storage(loadConfig(opts.configPath));
  try {
    return await withStorage(storage, async () => {
      const engine = storage.engine();
      if (opts.sub === "restore") {
        const r = await restoreVersionPrune(engine, opts.from!);
        const ok = r.conflicts.length === 0;
        if (opts.json) console.log(JSON.stringify({ ok, ...r }));
        else {
          console.log(`restored ${r.inserted} of ${r.rows} version(s); ${r.already_present} already present`);
          for (const s of r.skipped) console.log(`  skipped ${s.slug} v${s.version_n}: ${s.reason}`);
          for (const c of r.conflicts) console.log(`  conflict ${c.slug} v${c.version_n}: another version is stored under that number; not restored`);
        }
        return ok ? 0 : 1;
      }
      if (opts.apply !== true) {
        const { rows: _rows, ...p } = await planVersionPrune(engine, rule);
        if (opts.json) console.log(JSON.stringify({ ok: true, preview: true, ...p }));
        else show(p, ruleText, false);
        return 0;
      }
      const r = await applyVersionPrune(engine, { ...rule, expect: opts.expect ?? "", ...(opts.exportPath !== undefined ? { exportPath: opts.exportPath } : {}) });
      if (opts.json) console.log(JSON.stringify({ ok: true, ...r }));
      else {
        show(r, ruleText, true);
        console.log(`export ${r.export_path} sha256 ${r.export_sha256}; undo: memrain pages versions restore --from ${r.export_path}`);
      }
      return 0;
    }, { owned: opts.storage === undefined });
  } catch (e) {
    if (!(e instanceof VersionPruneError)) throw e;
    if (opts.json) console.log(JSON.stringify({ ok: false, error: e.code, message: e.message }));
    else console.error(`memrain pages versions ${opts.sub}: ${e.message}`);
    return 1;
  }
}
