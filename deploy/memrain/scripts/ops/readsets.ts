/**
 * Print what every live credential and every enabled member's /app session
 * reads, as the running code decides it, for a before/after comparison around
 * an access change (C6 runbook, PLAN-2026-12-09-remaining).
 *
 * Usage, on the brain host (the image holds src/ only, so copy it in first,
 * and again into a new container after every deploy):
 *   docker compose cp deploy/memrain/scripts/ops/readsets.ts memrain:/app/scripts/ops/readsets.ts
 *   docker compose exec -T memrain bun /app/scripts/ops/readsets.ts > readsets-<when>.json
 * Locally: bun deploy/memrain/scripts/ops/readsets.ts (uses ~/.memrain/config.json).
 *
 * Read-only: it opens the database without migrating it. Exits 1 when the
 * read sets cannot be worked out. One statement for the credentials and one
 * per enabled member (an ops snapshot, not a request path).
 */
import "../../src/core/env-compat.ts";
import { loadConfig } from "../../src/core/config.ts";
import { Storage } from "../../src/core/storage.ts";
import { withStorage } from "../../src/commands/with-storage.ts";
import { credentialReadSets } from "../../src/core/unread-sources.ts";
import { memberAppSources } from "../../src/core/collection-access.ts";

const storage = new Storage(loadConfig());
const out = await withStorage(storage, async () => {
  const e = storage.engine();
  const state = (await e.query<{ model: string; revision: string | number }>(`SELECT model, revision FROM access_state WHERE id = 1`)).rows[0];
  const creds = await credentialReadSets(e);
  if (!state || creds === null) return null;
  const members = (await e.query<{ id: string }>(`SELECT id FROM members WHERE status = 'enabled' ORDER BY id`)).rows;
  const apps: Record<string, string[]> = {};
  for (const m of members) apps[m.id] = await memberAppSources(e, m.id);
  return {
    state: { model: state.model, revision: Number(state.revision) },
    credentials: creds
      .map((c) => ({ kind: c.kind, id: c.id, reads: c.reads === undefined ? null : [...c.reads].sort() }))
      .sort((a, b) => `${a.kind}:${a.id}`.localeCompare(`${b.kind}:${b.id}`)),
    members: apps,
  };
}, { migrate: false });

if (out === null) {
  console.error("readsets: the read sets could not be worked out (schema unknown or no access state)");
  process.exit(1);
}
console.log(JSON.stringify(out, null, 2));
