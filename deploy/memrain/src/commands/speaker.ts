/**
 * `memrain speaker backfill [--preview] [--json]`                 preview
 * `memrain speaker backfill --apply --expect <hash> [--json]`     apply
 *
 * Stamp speaker_owner on stored mail threads and transcript parts that prove
 * which speaker is the owner (core/speaker-backfill.ts). The preview prints,
 * per source and page kind, how many pages would get the marker and why the
 * others cannot, with the plan hash; nothing changes until `--apply` with that
 * hash. No model call; facts are not extracted again. Trusted local CLI only.
 */
import { Storage } from "../core/storage.ts";
import { loadConfig } from "../core/config.ts";
import { applySpeakerBackfill, previewSpeakerBackfill, SpeakerBackfillError, type BackfillPreview } from "../core/speaker-backfill.ts";
import { withStorage } from "./with-storage.ts";

export interface SpeakerOptions {
  sub?: string;
  apply?: boolean;
  expect?: string;
  json?: boolean;
  configPath?: string;
  storage?: Storage;
}

function show(p: BackfillPreview, applied: number | null): void {
  console.log(`${applied === null ? "would stamp" : "stamped"} speaker_owner on ${applied ?? p.eligible} page(s); ${p.skipped} page(s) cannot be proven`);
  for (const g of p.groups) {
    const why = Object.entries(g.skipped).sort(([a], [b]) => a.localeCompare(b)).map(([r, n]) => `${r} ${n}`).join(", ");
    console.log(`  ${g.source_id}\t${g.kind}\teligible ${g.eligible}${why ? `\tskipped: ${why}` : ""}`);
  }
  if (applied === null) {
    for (const s of p.sample) console.log(`  e.g. ${s}`);
    console.log(`plan_hash ${p.plan_hash}`);
    if (p.eligible > 0) console.log(`apply with: memrain speaker backfill --apply --expect ${p.plan_hash}`);
  }
}

export async function runSpeaker(opts: SpeakerOptions): Promise<number> {
  if (opts.sub !== "backfill") {
    console.error("usage: memrain speaker backfill [--preview] | --apply --expect <hash> [--json]");
    return 2;
  }
  if (opts.apply !== true && opts.expect !== undefined) {
    console.error("memrain speaker backfill: --expect goes with --apply");
    return 2;
  }
  const storage = opts.storage ?? new Storage(loadConfig(opts.configPath));
  try {
    return await withStorage(storage, async () => {
      const engine = storage.engine();
      if (opts.apply !== true) {
        const p = await previewSpeakerBackfill(engine);
        const { items: _items, ...summary } = p;
        if (opts.json) console.log(JSON.stringify({ ok: true, preview: true, ...summary }));
        else show(p, null);
        return 0;
      }
      const r = await applySpeakerBackfill(engine, opts.expect ?? "");
      const { items: _items, ...summary } = r;
      if (opts.json) console.log(JSON.stringify({ ok: true, ...summary }));
      else show(r, r.applied);
      return 0;
    }, { owned: opts.storage === undefined });
  } catch (e) {
    if (!(e instanceof SpeakerBackfillError)) throw e;
    if (opts.json) console.log(JSON.stringify({ ok: false, error: e.code, message: e.message }));
    else console.error(`memrain speaker backfill: ${e.message}`);
    return 1;
  }
}
