/**
 * Migration 221 drops the per-credential source lists (group_sources,
 * credential_read_shared, source_share_restrictions and its audit) after
 * keeping every row in collection_audit. It refuses a brain that still reads
 * through the lists unless that brain is empty, switches an empty one, and its
 * down file brings the tables and their rows back exactly.
 */
import { describe, expect, it, setDefaultTimeout } from "bun:test";
import { storageEngines } from "./helpers/storage-engines.ts";
import { discoverMigrations, revertMigration, runMigrations } from "../src/core/migrate.ts";
import { registerSource } from "../src/core/sources.ts";
import type { Engine } from "../src/core/engine/interface.ts";

setDefaultTimeout(90_000);

const LEGACY = ["group_sources", "credential_read_shared", "source_share_restrictions", "source_share_restriction_audit"] as const;

async function exists(e: Engine, table: string): Promise<boolean> {
  const r = await e.query<{ t: string | null }>(`SELECT to_regclass($1)::text AS t`, [table]);
  return r.rows[0]!.t !== null;
}

async function state(e: Engine): Promise<{ model: string; switched_by: string | null }> {
  return (await e.query<{ model: string; switched_by: string | null }>(`SELECT model, switched_by FROM access_state WHERE id = 1`)).rows[0]!;
}

async function latest(e: Engine): Promise<number> {
  return Number((await e.query<{ id: number }>(`SELECT max(id)::int AS id FROM migrations`)).rows[0]!.id);
}

/** Every row of the four tables, as JSON, in a stable order. */
async function legacyRows(e: Engine): Promise<Record<string, unknown[]>> {
  const out: Record<string, unknown[]> = {};
  for (const t of LEGACY) out[t] = (await e.query<{ j: unknown }>(`SELECT to_jsonb(x) AS j FROM ${t} x ORDER BY to_jsonb(x)::text`)).rows.map((r) => r.j);
  return out;
}

/** The brain as it was before 221: the template is migrated to the latest, so take 221 back off. */
async function at220(e: Engine): Promise<void> {
  await revertMigration(e, 227);
  await revertMigration(e, 226);
  await revertMigration(e, 225);
  await revertMigration(e, 224);
  await revertMigration(e, 223);
  await revertMigration(e, 222);
  await revertMigration(e, 221);
  expect(await latest(e)).toBe(220);
  for (const t of LEGACY) expect(await exists(e, t)).toBe(true);
}

async function refusal(e: Engine): Promise<string> {
  try {
    await runMigrations(e);
    return "applied";
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
}

for (const { name, open } of storageEngines(process.env.MEMRAIN_TEST_POSTGRES_URL)) describe(`migration 221 (${name})`, () => {
  // Value: protects=221 is the latest migration and a new brain starts in collections with no list table left;
  // fails_when=221 leaves a table, or a new brain stays on the legacy model the code no longer has.
  it("drops the four tables and switches an empty brain", async () => {
    const db = await open();
    const e = db.storage.engine();
    try {
      expect(Math.max(...discoverMigrations().map((m) => m.id))).toBe(227);
      for (const t of LEGACY) expect(await exists(e, t)).toBe(false);
      expect(await state(e)).toEqual({ model: "collections", switched_by: "migration-221" });
      const audit = await e.query<{ action: string; actor: string }>(`SELECT action, actor FROM collection_audit WHERE actor = 'migration-221' ORDER BY id`);
      expect(audit.rows.map((r) => r.action)).toEqual(["switch", "legacy_removed"]);
    } finally { await db.close(); }
  });

  // Value: protects=a Lite v0.26 brain (pages, members, credentials, no list rows) is switched by the migrator right
  // before 221 (core/legacy-access-switch.ts, proven in lite_upgrade_from_v0262) instead of refused;
  // fails_when=the switch hook stops running, and every Lite brain is stuck at 220.
  it("switches a legacy brain without list rows before 221", async () => {
    const cases: Array<[string, (e: Engine) => Promise<unknown>]> = [
      ["a page", (e) => e.query(`INSERT INTO pages (slug, type, title, markdown_body, content_hash, source_id) VALUES ('p1', 'note', 'P', 'x', 'h-p1', 'default')`)],
      ["a member", (e) => e.query(`INSERT INTO members (id) VALUES ('alice')`)],
      ["a token", (e) => e.query(`INSERT INTO access_tokens (name, token_hash, scopes, permissions) VALUES ('k', 'h', ARRAY['read'], '{}'::jsonb)`)],
    ];
    for (const [what, seed] of cases) {
      const db = await open();
      const e = db.storage.engine();
      try {
        await at220(e);
        await seed(e);
        expect({ what, applied: (await runMigrations(e)).applied.map((m) => m.id) }).toEqual({ what, applied: [221, 222, 223, 224, 225, 226, 227] });
        expect({ what, state: await state(e) }).toEqual({ what, state: { model: "collections", switched_by: "legacy-access-switch" } });
      } finally { await db.close(); }
    }
  });

  // Value: protects=a brain that still reads through the lists is never upgraded past them silently: one list row
  // refuses 221, and the refusal changes nothing; fails_when=the guard counts a populated brain as empty, or a refused
  // run half-applies.
  it("refuses a legacy brain that holds list rows, and changes nothing", async () => {
    const cases: Array<[string, (e: Engine) => Promise<unknown>, RegExp]> = [
      ["a group share", async (e) => {
        await registerSource(e, { id: "wiki", kind: "other", pathPrefix: "/wiki" });
        await e.query(`INSERT INTO groups (id) VALUES ('team')`);
        await e.query(`INSERT INTO group_sources (group_id, source_id) VALUES ('team', 'wiki')`);
      }, /group shares/],
    ];
    for (const [what, seed, message] of cases) {
      const db = await open();
      const e = db.storage.engine();
      try {
        await at220(e);
        expect({ what, state: await state(e) }).toEqual({ what, state: { model: "legacy", switched_by: null } });
        await seed(e);
        const before = await legacyRows(e);
        const why = await refusal(e);
        expect({ what, why }).toEqual({ what, why: expect.stringMatching(message) });
        expect(why).toContain("memrain collections switch");
        expect(await latest(e)).toBe(220);
        expect(await state(e)).toEqual({ model: "legacy", switched_by: null });
        expect(await legacyRows(e)).toEqual(before);
      } finally { await db.close(); }
    }
  });

  // Value: protects=the audit export: every restriction audit row reaches collection_audit with its own id, action,
  // source, actor, via and time, every list row is kept whole, and one summary counts them; fails_when=221 drops a row
  // it did not copy, or rewrites who did what and when.
  it("keeps every row of a switched brain in collection_audit before the drop", async () => {
    const db = await open();
    const e = db.storage.engine();
    try {
      await at220(e);
      await e.query(`UPDATE access_state SET model = 'collections', switched_at = now(), switched_by = 'ops' WHERE id = 1`);
      await registerSource(e, { id: "wiki", kind: "other", pathPrefix: "/wiki" });
      await registerSource(e, { id: "gone", kind: "other", pathPrefix: "/gone" });
      await e.query(`INSERT INTO groups (id) VALUES ('team')`);
      await e.query(`INSERT INTO group_sources (group_id, source_id, created_at) VALUES ('team', 'wiki', '2026-11-01T10:00:00Z')`);
      await e.query(`INSERT INTO source_share_restrictions (source_id, actor, via, created_at) VALUES ('wiki', 'ops', 'cli', '2026-11-01T10:00:00Z')`);
      await e.query(`INSERT INTO credential_read_shared (credential_kind, credential_id, actor, via, created_at) VALUES ('token', '7', 'admin', 'admin_api', '2026-11-02T09:00:00Z')`);
      await e.query(
        `INSERT INTO source_share_restriction_audit (source_id, action, actor, via, created_at) VALUES
           ('wiki', 'restrict', 'ops', 'cli', '2026-11-01T10:00:00Z'),
           ('gone', 'restrict', 'migration-200', 'migration', '2026-10-01T08:00:00Z'),
           ('gone', 'unrestrict', 'admin', 'admin_api', '2026-10-05T08:00:00Z')`,
      );
      const audit = (await e.query<{ id: string; source_id: string; action: string; actor: string; via: string; created_at: unknown }>(
        `SELECT id::text AS id, source_id, action, actor, via, created_at FROM source_share_restriction_audit ORDER BY id`,
      )).rows;

      expect((await runMigrations(e)).applied.map((m) => m.id)).toEqual([221, 222, 223, 224, 225, 226, 227]);
      for (const t of LEGACY) expect(await exists(e, t)).toBe(false);
      expect(await state(e)).toEqual({ model: "collections", switched_by: "ops" });

      const kept = (await e.query<{ subject_source: string; after: Record<string, unknown>; actor: string; via: string; created_at: unknown }>(
        `SELECT subject_source, after, actor, via, created_at FROM collection_audit WHERE action = 'legacy_share_restriction' ORDER BY (after->>'legacy_id')::bigint`,
      )).rows;
      expect(kept.map((k) => ({ id: String(k.after.legacy_id), source_id: k.subject_source, action: k.after.action, actor: k.actor, via: k.via, at: new Date(String(k.created_at)).toISOString() })))
        .toEqual(audit.map((a) => ({ id: a.id, source_id: a.source_id, action: a.action, actor: a.actor, via: a.via, at: new Date(String(a.created_at)).toISOString() })));

      const dropped = (await e.query<{ grantee_kind: string | null; grantee_id: string | null; subject_source: string | null; before: { table: string; row: Record<string, unknown> } }>(
        `SELECT grantee_kind, grantee_id, subject_source, before FROM collection_audit WHERE action = 'legacy_row_dropped' ORDER BY before->>'table'`,
      )).rows;
      expect(dropped.map((d) => [d.before.table, d.subject_source, d.grantee_kind, d.grantee_id])).toEqual([
        ["credential_read_shared", null, "token", "7"],
        ["group_sources", "wiki", "group", "team"],
        ["source_share_restrictions", "wiki", null, null],
      ]);
      const summary = await e.query<{ after: Record<string, number> }>(`SELECT after FROM collection_audit WHERE action = 'legacy_removed'`);
      expect(summary.rows.map((r) => r.after)).toEqual([{ group_sources: 1, source_share_restrictions: 1, credential_read_shared: 1, source_share_restriction_audit: 3 }]);
    } finally { await db.close(); }
  });

  // Value: protects=the restore path of an upgrade window: 221's down file brings the four tables back with exactly
  // the rows they held (restriction audit ids and the next id included), takes its own audit rows away, and 221 then
  // applies again; fails_when=the down loses, changes or renumbers a row, or a reapply fails.
  it("reverts to exactly the rows it dropped, and reapplies", async () => {
    const db = await open();
    const e = db.storage.engine();
    try {
      await at220(e);
      await e.query(`UPDATE access_state SET model = 'collections', switched_at = now(), switched_by = 'ops' WHERE id = 1`);
      await registerSource(e, { id: "wiki", kind: "other", pathPrefix: "/wiki" });
      await e.query(`INSERT INTO groups (id) VALUES ('team')`);
      await e.query(`INSERT INTO group_sources (group_id, source_id) VALUES ('team', 'wiki')`);
      await e.query(`INSERT INTO source_share_restrictions (source_id, actor, via) VALUES ('wiki', 'ops', 'cli')`);
      await e.query(`INSERT INTO credential_read_shared (credential_kind, credential_id, actor, via) VALUES ('client', 'memrain_cl_x', 'ops', 'cli')`);
      await e.query(`INSERT INTO source_share_restriction_audit (source_id, action, actor, via) VALUES ('wiki', 'restrict', 'ops', 'cli'), ('wiki', 'unrestrict', 'ops', 'cli'), ('wiki', 'restrict', 'admin', 'admin_api')`);
      await e.query(`DELETE FROM source_share_restriction_audit WHERE action = 'unrestrict'`);
      const before = await legacyRows(e);
      const auditBefore = (await e.query<{ n: number }>(`SELECT count(*)::int AS n FROM collection_audit`)).rows[0]!.n;

      await runMigrations(e);
      await revertMigration(e, 227);
      await revertMigration(e, 226);
      await revertMigration(e, 225);
      await revertMigration(e, 224);
      await revertMigration(e, 223);
      await revertMigration(e, 222);
      await revertMigration(e, 221);
      expect(await latest(e)).toBe(220);
      expect(await legacyRows(e)).toEqual(before);
      expect(await state(e)).toEqual({ model: "collections", switched_by: "ops" });
      expect((await e.query<{ n: number }>(`SELECT count(*)::int AS n FROM collection_audit`)).rows[0]!.n).toBe(auditBefore);
      // The sequence goes on after the highest restored id, so the next row cannot collide.
      const next = await e.query<{ id: string }>(
        `INSERT INTO source_share_restriction_audit (source_id, action, actor, via) VALUES ('wiki', 'unrestrict', 'ops', 'cli') RETURNING id::text AS id`,
      );
      expect(Number(next.rows[0]!.id)).toBe(Math.max(...before.source_share_restriction_audit!.map((r) => Number((r as { id: number }).id))) + 1);

      expect((await runMigrations(e)).applied.map((m) => m.id)).toEqual([221, 222, 223, 224, 225, 226, 227]);
      expect((await runMigrations(e)).applied).toEqual([]);
      for (const t of LEGACY) expect(await exists(e, t)).toBe(false);
    } finally { await db.close(); }
  });

  // Value: protects=a rollback never hands a dropped share to a group or source that only reuses the old id;
  // fails_when=the down restores a group_sources or restriction row onto a group or source created after the row.
  it("restores no row onto a group or source created again under the same id", async () => {
    const db = await open();
    const e = db.storage.engine();
    try {
      await at220(e);
      await e.query(`UPDATE access_state SET model = 'collections', switched_at = now(), switched_by = 'ops' WHERE id = 1`);
      await registerSource(e, { id: "wiki", kind: "other", pathPrefix: "/wiki" });
      await registerSource(e, { id: "kept", kind: "other", pathPrefix: "/kept" });
      await e.query(`INSERT INTO groups (id, created_at) VALUES ('team', '2026-10-01T00:00:00Z'), ('ops', '2026-10-01T00:00:00Z')`);
      await e.query(`UPDATE sources SET created_at = '2026-10-01T00:00:00Z' WHERE id IN ('wiki', 'kept')`);
      await e.query(`INSERT INTO group_sources (group_id, source_id, created_at) VALUES ('team', 'kept', '2026-11-01T00:00:00Z'), ('ops', 'wiki', '2026-11-01T00:00:00Z'), ('ops', 'kept', '2026-11-01T00:00:00Z')`);
      await e.query(`INSERT INTO source_share_restrictions (source_id, actor, via, created_at) VALUES ('wiki', 'ops', 'cli', '2026-11-01T00:00:00Z'), ('kept', 'ops', 'cli', '2026-11-01T00:00:00Z')`);
      expect((await runMigrations(e)).applied.map((m) => m.id)).toEqual([221, 222, 223, 224, 225, 226, 227]);

      // After 221: group "team" and source "wiki" are deleted and made again, as different ones.
      await e.query(`DELETE FROM groups WHERE id = 'team'`);
      await e.query(`INSERT INTO groups (id) VALUES ('team')`);
      await e.query(`DELETE FROM sources WHERE id = 'wiki'`);
      await registerSource(e, { id: "wiki", kind: "other", pathPrefix: "/wiki" });

      await revertMigration(e, 227);
      await revertMigration(e, 226);
      await revertMigration(e, 225);
      await revertMigration(e, 224);
      await revertMigration(e, 223);
      await revertMigration(e, 222);
      await revertMigration(e, 221);
      const rows = await legacyRows(e);
      expect(rows.group_sources!.map((r) => `${(r as { group_id: string }).group_id}:${(r as { source_id: string }).source_id}`).sort()).toEqual(["ops:kept"]);
      expect(rows.source_share_restrictions!.map((r) => (r as { source_id: string }).source_id)).toEqual(["kept"]);
    } finally { await db.close(); }
  });

  // Value: protects=a rollback never reopens access: a brain 221 switched that gained a member, credential or
  // collection since stays on collections; fails_when=the down puts such a brain on the legacy model, where the
  // rows written under collections rules would be read by the legacy rules.
  it("refuses to put a brain back on the legacy model once it holds members, credentials or collections", async () => {
    const cases: Array<[string, (e: Engine) => Promise<unknown>]> = [
      ["a member", (e) => e.query(`INSERT INTO members (id) VALUES ('alice')`)],
      ["a token", (e) => e.query(`INSERT INTO access_tokens (name, token_hash, scopes, permissions) VALUES ('k', 'h', ARRAY['read'], '{}'::jsonb)`)],
      ["a collection", (e) => e.query(`INSERT INTO collections (id, display_name, visibility, actor, via) VALUES ('c-x', 'X', 'open', 'test', 'cli')`)],
    ];
    for (const [what, seed] of cases) {
      const db = await open();
      const e = db.storage.engine();
      try {
        expect({ what, state: await state(e) }).toEqual({ what, state: { model: "collections", switched_by: "migration-221" } });
        await revertMigration(e, 227);
        await revertMigration(e, 226);
        await revertMigration(e, 225);
        await revertMigration(e, 224);
        await revertMigration(e, 223);
        await revertMigration(e, 222);
        await seed(e);
        await expect(revertMigration(e, 221)).rejects.toThrow(/holds members, credentials or collections/);
        expect({ what, latest: await latest(e), state: await state(e) })
          .toEqual({ what, latest: 221, state: { model: "collections", switched_by: "migration-221" } });
      } finally { await db.close(); }
    }
  });

  // Value: protects=the down puts an empty brain 221 switched back on the model it found, and refuses unless 221 is the
  // latest migration; fails_when=the down leaves a brain switched that never chose collections, or runs out of order.
  it("puts an empty brain back on the legacy model, and runs only as the latest", async () => {
    const db = await open();
    const e = db.storage.engine();
    try {
      await at220(e);
      expect(await state(e)).toEqual({ model: "legacy", switched_by: null });
      expect((await e.query<{ n: number }>(`SELECT count(*)::int AS n FROM collection_audit WHERE actor = 'migration-221'`)).rows[0]!.n).toBe(0);
      await expect(revertMigration(e, 221)).rejects.toThrow();
    } finally { await db.close(); }
  });
});
