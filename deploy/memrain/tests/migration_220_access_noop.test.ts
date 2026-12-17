/**
 * Migration 220: access_state.revision moves only when an access input really
 * changes. Before it, every boot bumped the revision: serve re-registers each
 * MEMRAIN_CODE_PATHS source with an upsert whose SET lists `kind`, and an
 * `UPDATE OF kind` trigger fires whenever the column is in the SET list, even
 * with the value unchanged. A bump drops every cached read set and makes a
 * `collections plan` preview taken before a restart stale after it.
 */
import { afterAll, beforeAll, describe, expect, it, setDefaultTimeout } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { storageEngines } from "./helpers/storage-engines.ts";
import { discoverMigrations, revertMigration, runMigrations } from "../src/core/migrate.ts";
import { registerSource } from "../src/core/sources.ts";
import { addMember, type MemberActor } from "../src/core/members.ts";
import { resolveQuiescence } from "../src/core/quiescence.ts";
import { startBackgroundWork, type BackgroundDeps } from "../src/commands/serve.ts";
import type { loadConfig } from "../src/core/config.ts";
import type { Storage } from "../src/core/storage.ts";
import type { Engine } from "../src/core/engine/interface.ts";

setDefaultTimeout(60_000);

const OPS: MemberActor = { actor: "ops", via: "cli" };
let codeRoot: string;
const savedCodePaths = process.env.MEMRAIN_CODE_PATHS;

beforeAll(() => {
  codeRoot = mkdtempSync(join(tmpdir(), "memrain-220-code-"));
});
afterAll(() => {
  rmSync(codeRoot, { recursive: true, force: true });
  if (savedCodePaths === undefined) delete process.env.MEMRAIN_CODE_PATHS;
  else process.env.MEMRAIN_CODE_PATHS = savedCodePaths;
});

async function revision(e: Engine): Promise<number> {
  const r = await e.query<{ revision: string }>(`SELECT revision::text AS revision FROM access_state WHERE id = 1`);
  return Number(r.rows[0]!.revision);
}

/** serve's boot work with the real source registration; the sweep, worker and cycle stay off. */
async function boot(storage: Storage): Promise<void> {
  process.env.MEMRAIN_CODE_PATHS = codeRoot;
  const registrations: Promise<unknown>[] = [];
  const deps = {
    registerSource: (...args: Parameters<typeof registerSource>) => {
      const p = registerSource(...args);
      registrations.push(p);
      return p;
    },
    sweepCodeRoots: async () => ({ scanned: 0, reindexed: 0, skipped: 0, parseErrors: 0, errors: [], perRoot: [] }),
    startCycleLoop: () => ({ stop: async () => {} }),
    startWorker: () => {},
    workerIntervalMs: 60_000,
  } as unknown as BackgroundDeps;
  const log = console.log;
  console.log = () => {};
  try {
    const { worker } = startBackgroundWork(storage, {} as ReturnType<typeof loadConfig>, resolveQuiescence({}), deps);
    await worker.stop();
  } finally {
    console.log = log;
  }
  expect(registrations.length).toBe(1);
  await Promise.all(registrations);
}

for (const { name, open } of storageEngines(process.env.MEMRAIN_TEST_POSTGRES_URL)) describe(`migration 220 access no-op writes (${name})`, () => {
  // Value: protects=a restart leaves access_state.revision where it was, so cached read sets and a collections
  // preview survive a deploy; fails_when=the boot code-source registration (or any upsert that rewrites an
  // unchanged watched column) bumps the revision again.
  it("a second boot leaves the revision unchanged", async () => {
    const db = await open();
    const e = db.storage.engine();
    try {
      await boot(db.storage);
      const first = await revision(e);
      await boot(db.storage);
      expect(await revision(e)).toBe(first);
      // A real change through the same writer still bumps, exactly once.
      await registerSource(e, { id: "x-code", kind: "other", pathPrefix: "/x/" });
      const before = await revision(e);
      await registerSource(e, { id: "x-code", kind: "code", pathPrefix: "/x/" });
      expect(await revision(e)).toBe(before + 1);
    } finally { await db.close(); }
  });

  // Value: protects=every access trigger skips an UPDATE that leaves its watched columns (or, for the generic
  // tables, the whole row) as they were, the config trigger skips an unchanged owner/reads-members value, and a
  // real change still bumps once; fails_when=a no-op write invalidates every read set, or the skip hides a
  // real change (a cached read set would then outlive it).
  it("skips no-op updates and still bumps on a real change", async () => {
    const db = await open();
    const e = db.storage.engine();
    try {
      // The triggers on a brain still in legacy mode (221 switches an empty brain; a member then gets a personal collection).
      await revertMigration(e, 227);
      await revertMigration(e, 226);
      await revertMigration(e, 225);
      await revertMigration(e, 224);
      await revertMigration(e, 223);
      await revertMigration(e, 222);
      await revertMigration(e, 221);
      await registerSource(e, { id: "s1", kind: "other", pathPrefix: "/s1" });
      await registerSource(e, { id: "s2", kind: "other", pathPrefix: "/s2" });
      await registerSource(e, { id: "p-alice", kind: "other", pathPrefix: "/p-alice" });
      await addMember(e, "alice", { personalSource: "p-alice" }, OPS);
      await e.query(`INSERT INTO groups (id) VALUES ('gg')`);
      await e.query(`INSERT INTO group_members (group_id, member_id) VALUES ('gg', 'alice')`);
      await e.query(`INSERT INTO member_sources (source_id, member_id, kind) VALUES ('s1', 'alice', 'mailbox')`);
      await e.query(`INSERT INTO access_tokens (name, token_hash, scopes) VALUES ('k', 'h-k', ARRAY['read'])`);
      await e.query(`INSERT INTO oauth_clients (client_id, client_name) VALUES ('c', 'C')`);
      await e.query(
        `INSERT INTO oauth_enrollments (id, code_hash, client_id, source_id, federated_read, expires_at) VALUES ('en', 'h', 'c', 's1', ARRAY['s1'], now() + interval '1 day')`,
      );
      await e.query(`INSERT INTO collections (id, display_name, visibility, actor, via) VALUES ('work', 'Work', 'restricted', 'ops', 'cli')`);
      await e.query(`INSERT INTO collection_grants (collection_id, grantee_kind, grantee_id, actor, via) VALUES ('work', 'token', 'k', 'ops', 'cli')`);
      await e.query(`INSERT INTO credential_scopes (credential_kind, credential_id, mode, actor, via) VALUES ('token', 'k', 'all_open', 'ops', 'cli')`);
      await e.query(`INSERT INTO config (key, value) VALUES ('access.owner_reads_members', '0')`);
      await e.query(`INSERT INTO config (key, value) VALUES ('access.owner_member', 'alice')`);
      await e.query(`UPDATE access_tokens SET revoked_at = now() WHERE name = 'k'`);
      await e.query(`UPDATE oauth_enrollments SET revoked_at = now() WHERE id = 'en'`);

      const noops: Array<[string, string]> = [
        ["sources (registerSource upsert)", `INSERT INTO sources (id, kind, path_prefix) VALUES ('s2', 'other', '/s2') ON CONFLICT (id) DO UPDATE SET kind = EXCLUDED.kind`],
        ["sources", `UPDATE sources SET collection_id = collection_id, archived = archived, owner_only = owner_only, kind = kind WHERE id = 's2'`],
        ["members", `UPDATE members SET status = status, personal_source_id = personal_source_id WHERE id = 'alice'`],
        ["access_tokens", `UPDATE access_tokens SET member_id = member_id, revoked_at = revoked_at WHERE name = 'k'`],
        ["oauth_clients", `UPDATE oauth_clients SET member_id = member_id, deleted_at = deleted_at WHERE client_id = 'c'`],
        ["oauth_enrollments (re-revoke)", `UPDATE oauth_enrollments SET revoked_at = COALESCE(revoked_at, NOW()) WHERE id = 'en'`],
        ["collections", `UPDATE collections SET visibility = visibility WHERE id = 'work'`],
        ["collection_grants", `UPDATE collection_grants SET grantee_id = grantee_id`],
        ["credential_scopes", `UPDATE credential_scopes SET mode = mode`],
        ["group_members", `UPDATE group_members SET member_id = member_id`],
        ["member_sources", `UPDATE member_sources SET kind = kind`],
        ["config owner_reads_members", `UPDATE config SET value = value WHERE key = 'access.owner_reads_members'`],
        ["config owner_member", `INSERT INTO config (key, value) VALUES ('access.owner_member', 'alice') ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`],
      ];
      for (const [what, sql] of noops) {
        const before = await revision(e);
        await e.query(sql);
        expect({ what, bumped: (await revision(e)) !== before }).toEqual({ what, bumped: false });
      }

      const changes: Array<[string, string]> = [
        ["sources.kind", `INSERT INTO sources (id, kind, path_prefix) VALUES ('s2', 'vault', '/s2') ON CONFLICT (id) DO UPDATE SET kind = EXCLUDED.kind`],
        ["sources.archived", `UPDATE sources SET archived = true WHERE id = 's2'`],
        ["sources.owner_only", `UPDATE sources SET owner_only = true WHERE id = 's2'`],
        ["sources.collection_id", `UPDATE sources SET collection_id = 'work' WHERE id = 's2'`],
        ["members.status", `UPDATE members SET status = 'disabled' WHERE id = 'alice'`],
        ["access_tokens.revoked_at", `UPDATE access_tokens SET revoked_at = NULL WHERE name = 'k'`],
        ["oauth_clients.member_id", `UPDATE oauth_clients SET member_id = 'alice' WHERE client_id = 'c'`],
        ["collections", `UPDATE collections SET visibility = 'open' WHERE id = 'work'`],
        ["config owner_reads_members", `UPDATE config SET value = '1' WHERE key = 'access.owner_reads_members'`],
      ];
      for (const [what, sql] of changes) {
        const before = await revision(e);
        await e.query(sql);
        expect({ what, delta: (await revision(e)) - before }).toEqual({ what, delta: 1 });
      }
      // A non-watched column of a watched table is still no access input.
      const before = await revision(e);
      await e.query(`UPDATE sources SET path_prefix = '/s2b' WHERE id = 's2'`);
      expect(await revision(e)).toBe(before);
    } finally { await db.close(); }
  });

  // Value: protects=220 reverting to 218's triggers (a no-op update bumps again) and reapplying cleanly;
  // fails_when=the down leaves the argument-carrying triggers or the skip behind, or the up does not reapply.
  it("reverts and reapplies", async () => {
    const db = await open();
    const e = db.storage.engine();
    try {
      expect(Math.max(...discoverMigrations().map((m) => m.id))).toBe(227);
      await revertMigration(e, 227);
      await revertMigration(e, 226);
      await revertMigration(e, 225);
      await revertMigration(e, 224);
      await revertMigration(e, 223);
      await revertMigration(e, 222);
      await revertMigration(e, 221);
      await registerSource(e, { id: "s1", kind: "other", pathPrefix: "/s1" });
      const noop = `UPDATE sources SET kind = kind WHERE id = 's1'`;

      await revertMigration(e, 220);
      let before = await revision(e);
      await e.query(noop);
      expect(await revision(e)).toBe(before + 1);
      const args = await e.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM pg_trigger WHERE NOT tgisinternal AND tgname LIKE 'memrain\\_access\\_%' AND tgnargs > 0`,
      );
      expect(args.rows[0]!.n).toBe(0);

      expect((await runMigrations(e)).applied.map((m) => m.id)).toEqual([220, 221, 222, 223, 224, 225, 226, 227]);
      expect((await runMigrations(e)).applied).toEqual([]);
      before = await revision(e);
      await e.query(noop);
      expect(await revision(e)).toBe(before);
    } finally { await db.close(); }
  });
});
