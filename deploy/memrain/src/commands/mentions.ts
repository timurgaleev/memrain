/**
 * `memrain mentions pass [--preview] [--source ID] [--json]`                 preview
 * `memrain mentions pass --apply --expect <hash> [--source ID] [--json]`     apply
 *
 * The batch mentions pass (core/mentions-pass.ts): the preview counts, per
 * run, the pages whose gazetteer mention links would change, the links it
 * would add and remove (and how many removals point at an entity renamed,
 * merged or deleted since), why it stopped, and the plan hash; nothing
 * changes until `--apply` with that hash. No model call. Trusted local CLI
 * only.
 */
import { Storage } from "../core/storage.ts";
import { loadConfig } from "../core/config.ts";
import { applyMentionsPass, MentionsPassError, previewMentionsPass, type MentionsPassPreview } from "../core/mentions-pass.ts";
import { withStorage } from "./with-storage.ts";

export interface MentionsOptions {
  sub?: string;
  apply?: boolean;
  expect?: string;
  sourceId?: string;
  json?: boolean;
  configPath?: string;
  storage?: Storage;
}

function show(p: MentionsPassPreview, applied: number | null, sourceId: string | undefined): void {
  console.log(`${applied === null ? "would change" : "changed"} mention links on ${applied ?? p.pages_changed} of ${p.pages_scanned} page(s) in ${p.sources} source(s): +${p.links_to_add} -${p.links_to_remove} (${p.remove_stale_target} to a renamed, merged or deleted entity)`);
  console.log(`  stopped: ${p.stop_reason}${p.gazetteer_capped.length ? `; entity list capped in ${p.gazetteer_capped.join(", ")}` : ""}`);
  if (applied === null) {
    for (const s of p.sample) console.log(`  e.g. ${s}`);
    console.log(`plan_hash ${p.plan_hash}`);
    if (!p.gazetteer_enabled) console.log("MEMRAIN_GAZETTEER is off: apply is refused until it is on");
    else if (p.pages_changed > 0) console.log(`apply with: memrain mentions pass --apply --expect ${p.plan_hash}${sourceId ? ` --source ${sourceId}` : ""}`);
  }
}

export async function runMentions(opts: MentionsOptions): Promise<number> {
  if (opts.sub !== "pass") {
    console.error("usage: memrain mentions pass [--preview] [--source ID] | --apply --expect <hash> [--source ID] [--json]");
    return 2;
  }
  if (opts.apply !== true && opts.expect !== undefined) {
    console.error("memrain mentions pass: --expect goes with --apply");
    return 2;
  }
  if (opts.apply === true && !opts.expect) {
    console.error("memrain mentions pass --apply: --expect <plan hash> from the preview is required");
    return 2;
  }
  const storage = opts.storage ?? new Storage(loadConfig(opts.configPath));
  const scope = opts.sourceId ? { sourceId: opts.sourceId } : {};
  try {
    return await withStorage(storage, async () => {
      if (opts.apply !== true) {
        const p = await previewMentionsPass(storage, scope);
        const { items: _items, ...summary } = p;
        if (opts.json) console.log(JSON.stringify({ ok: true, preview: true, ...summary }));
        else show(p, null, opts.sourceId);
        return 0;
      }
      const r = await applyMentionsPass(storage, opts.expect!, scope);
      const { items: _items, ...summary } = r;
      if (opts.json) console.log(JSON.stringify({ ok: true, ...summary }));
      else {
        show(r, r.applied, opts.sourceId);
        if (r.changed_since > 0) console.log(`  ${r.changed_since} page(s) changed since the preview and were left to their own writes`);
      }
      return 0;
    }, { owned: opts.storage === undefined });
  } catch (e) {
    if (!(e instanceof MentionsPassError)) throw e;
    if (opts.json) console.log(JSON.stringify({ ok: false, error: e.code, message: e.message }));
    else console.error(`memrain mentions pass: ${e.message}`);
    return 1;
  }
}
