/**
 * `memrain attendance backfill [--preview] [--json]`                 preview
 * `memrain attendance backfill --apply --expect <hash> [--json]`     apply
 *
 * Attendance links for the meeting and call pages already stored that no
 * connector wrote (core/attendance.ts): the preview counts, over every
 * source, the pages it would change, the links it would add and remove, and
 * the attendees it cannot link (two pages share the name or email, nobody
 * matches, a first name alone), with the plan hash; nothing changes until
 * `--apply` with that hash. No model call. Trusted local CLI only.
 */
import { Storage } from "../core/storage.ts";
import { loadConfig } from "../core/config.ts";
import {
  applyAttendanceBackfill,
  AttendanceBackfillError,
  previewAttendanceBackfill,
  type AttendanceBackfillPreview,
} from "../core/attendance.ts";
import { withStorage } from "./with-storage.ts";

export interface AttendanceOptions {
  sub?: string;
  apply?: boolean;
  expect?: string;
  json?: boolean;
  configPath?: string;
  storage?: Storage;
}

function show(p: AttendanceBackfillPreview, applied: number | null): void {
  console.log(`${applied === null ? "would change" : "changed"} attendance links on ${applied ?? p.pages_changed} of ${p.pages_scanned} meeting page(s): +${p.links_to_add} -${p.links_to_remove}`);
  console.log(`  not linked: ambiguous ${p.ambiguous}, no exact match ${p.unmatched}, first name only ${p.single_word_skipped}`);
  if (applied === null) {
    for (const s of p.sample) console.log(`  e.g. ${s}`);
    console.log(`plan_hash ${p.plan_hash}`);
    if (p.pages_changed > 0) console.log(`apply with: memrain attendance backfill --apply --expect ${p.plan_hash}`);
  }
}

export async function runAttendance(opts: AttendanceOptions): Promise<number> {
  if (opts.sub !== "backfill") {
    console.error("usage: memrain attendance backfill [--preview] | --apply --expect <hash> [--json]");
    return 2;
  }
  if (opts.apply !== true && opts.expect !== undefined) {
    console.error("memrain attendance backfill: --expect goes with --apply");
    return 2;
  }
  const storage = opts.storage ?? new Storage(loadConfig(opts.configPath));
  try {
    return await withStorage(storage, async () => {
      const engine = storage.engine();
      if (opts.apply !== true) {
        const p = await previewAttendanceBackfill(engine);
        const { items: _items, ...summary } = p;
        if (opts.json) console.log(JSON.stringify({ ok: true, preview: true, ...summary }));
        else show(p, null);
        return 0;
      }
      const r = await applyAttendanceBackfill(engine, opts.expect ?? "");
      const { items: _items, ...summary } = r;
      if (opts.json) console.log(JSON.stringify({ ok: true, ...summary }));
      else {
        show(r, r.applied);
        if (r.changed_since > 0) console.log(`  ${r.changed_since} page(s) changed since the preview and were left to their own writes`);
      }
      return 0;
    }, { owned: opts.storage === undefined });
  } catch (e) {
    if (!(e instanceof AttendanceBackfillError)) throw e;
    if (opts.json) console.log(JSON.stringify({ ok: false, error: e.code, message: e.message }));
    else console.error(`memrain attendance backfill: ${e.message}`);
    return 1;
  }
}
