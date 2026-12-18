/**
 * Collections fixtures for tests. Every brain reads through collections since
 * migration 221: a credential scoped to sources reads only the collections it
 * is granted (or every open one with mode all_open), and a member's app reads
 * its personal collection plus the collections granted to its groups. These
 * helpers set that up through the real writers (core/collections.ts), so the
 * triggers and refusals a real change meets apply here too.
 *
 *   collect(e, id, sources, opts)    a collection holding `sources`, granted to groups and credentials
 *   readsExactly(e, cred, sources)   a credential reads exactly these sources (what its old source list gave)
 *   readsAllOpen(e, cred)            a credential reads every open collection, now and later
 *   groupReads(e, group, sources)    a group's members read these sources from /app and chat (what a group share gave)
 *   runMigrationsSwitched(e)         upgrade a brain holding data past 221: through 220, switch, then the rest
 */
import type { Engine } from "../../src/core/engine/interface.ts";
import { runMigrations, type MigrationResult } from "../../src/core/migrate.ts";
import { migrationsThrough } from "./migration-120.ts";
import {
  createCollection,
  getCollection,
  grantCollection,
  placeSource,
  setCredentialMode,
  type Grantee,
  type ScopedCredential,
  type Visibility,
} from "../../src/core/collections.ts";

export const TEST_COLLECTOR = { actor: "test", via: "cli" } as const;

async function apply(e: Engine) {
  const r = await e.query<{ r: string }>(`SELECT revision::text AS r FROM access_state WHERE id = 1`);
  return { dryRun: false, who: TEST_COLLECTOR, expectedRevision: Number(r.rows[0]!.r) };
}

async function sourceCollection(e: Engine, sourceId: string): Promise<string | null> {
  const r = await e.query<{ c: string | null }>(`SELECT collection_id AS c FROM sources WHERE id = $1`, [sourceId]);
  if (r.rows.length === 0) throw new Error(`test fixture: no source "${sourceId}"`);
  return r.rows[0]!.c;
}

/** A collection `id` holding `sources` (created when missing; open unless told), granted to `grants`. */
export async function collect(
  e: Engine,
  id: string,
  sources: readonly string[],
  opts: { visibility?: Visibility; name?: string; grants?: readonly Grantee[] } = {},
): Promise<void> {
  if (!(await getCollection(e, id))) {
    await createCollection(e, { id, displayName: opts.name ?? id, visibility: opts.visibility ?? "open" }, TEST_COLLECTOR);
  }
  for (const s of sources) {
    if ((await sourceCollection(e, s)) !== id) await placeSource(e, s, id, await apply(e));
  }
  for (const g of opts.grants ?? []) await grantCollection(e, id, g, await apply(e));
}

/**
 * Credential `cred` reads exactly `sources`, as its source list did before
 * collections: mode selected, and a grant on each source's collection. A
 * source in no collection gets a restricted one of its own (`only-<source>`),
 * so nobody else starts reading it. A source already in a collection (a
 * member's personal one included) is granted through that collection.
 */
export async function readsExactly(e: Engine, cred: ScopedCredential, sources: readonly string[]): Promise<void> {
  await setCredentialMode(e, cred, "selected", await apply(e));
  for (const s of sources) {
    let c = await sourceCollection(e, s);
    if (c === null) {
      c = `only-${s}`.toLowerCase().replace(/[^a-z0-9-]+/g, "-").slice(0, 63);
      await collect(e, c, [s], { visibility: "restricted" });
    }
    const granted = await e.query(
      `SELECT 1 FROM collection_grants WHERE collection_id = $1 AND grantee_kind = $2 AND grantee_id = $3`,
      [c, cred.kind, cred.id],
    );
    if (granted.rows.length === 0) await grantCollection(e, c, cred, await apply(e));
  }
}

/** Credential `cred` reads every open collection, the ones opened later included. */
export async function readsAllOpen(e: Engine, cred: ScopedCredential): Promise<void> {
  await setCredentialMode(e, cred, "all_open", await apply(e));
}

/**
 * Every member of `group` reads `sources` from its own /app session and member
 * chat, as a group share gave it before collections: a restricted collection
 * `group-<group>` holding them, granted to the group. A member's credential
 * still needs its own grant (readsExactly) to read them.
 */
export async function groupReads(e: Engine, group: string, sources: readonly string[]): Promise<string> {
  const id = `group-${group}`.slice(0, 63);
  await collect(e, id, sources, { visibility: "restricted" });
  const granted = await e.query(
    `SELECT 1 FROM collection_grants WHERE collection_id = $1 AND grantee_kind = 'group' AND grantee_id = $2`,
    [id, group],
  );
  if (granted.rows.length === 0) await grantCollection(e, id, { kind: "group", id: group }, await apply(e));
  return id;
}

/**
 * `runMigrations` for a brain that holds data, the way an operator upgrades it
 * since migration 221: through 220, then the switch to collections (on 0.54
 * that is `memrain collections switch`; a brain with no list rows needs no
 * proof, so these upgrade tests set the model), then the rest. 221 refuses a
 * brain that still reads through the lists. The result lists every migration
 * applied, in order, as one `runMigrations` call would.
 */
export async function runMigrationsSwitched(e: Engine): Promise<MigrationResult> {
  const through = migrationsThrough(220);
  let first: MigrationResult;
  try {
    first = await runMigrations(e, through.dir);
  } finally {
    through.cleanup();
  }
  // Recorded as 221's own switch, so 221's down file puts it back on the legacy model and a test can walk the
  // chain down past 218 again (218's down refuses a brain that reads through collections).
  await e.query(`UPDATE access_state SET model = 'collections', switched_at = now(), switched_by = 'migration-221' WHERE id = 1 AND model = 'legacy'`);
  const rest = await runMigrations(e);
  return { ...rest, applied: [...first.applied, ...rest.applied], fresh: first.fresh };
}

/**
 * A test that seeds people or keys on a new brain and then walks the migrations below 221 is simulating an older
 * brain. 221's down file refuses to put a brain it switched itself (an empty one) back on the legacy model once it
 * holds members, credentials or collections; dropping that switch record makes the switch the test's own.
 */
export async function asSwitchedByTest(e: Engine): Promise<void> {
  await e.query(`DELETE FROM collection_audit WHERE action = 'switch' AND actor = 'migration-221' AND after ->> 'empty_brain' = 'true'`);
}
