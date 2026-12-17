/**
 * Migration 218: the collections tables, the brain-wide access_state row and
 * the triggers that keep both honest.
 *
 * Shipping 218 changes no read: it writes only access_state (model legacy,
 * revision 1). The triggers bump that revision on every write that can change
 * who reads what, refuse a member's source outside its personal collection
 * (and anything else inside one), refuse a personal collection granted to a
 * group or to another member's credential, and the down file takes it all
 * back.
 */
import { describe, expect, it, setDefaultTimeout } from "bun:test";
import { storageEngines } from "./helpers/storage-engines.ts";
import { discoverMigrations, revertMigration, runMigrations } from "../src/core/migrate.ts";
import { registerSource } from "../src/core/sources.ts";
import { removeMember, type MemberActor } from "../src/core/members.ts";
import { ACCESS_INPUT_TABLES } from "../src/core/collections.ts";
import type { Engine } from "../src/core/engine/interface.ts";
import { seedMember } from "./helpers/member-seed.ts";

setDefaultTimeout(60_000);

const OPS: MemberActor = { actor: "ops", via: "cli" };

async function revision(e: Engine): Promise<number> {
  const r = await e.query<{ revision: string }>(`SELECT revision::text AS revision FROM access_state WHERE id = 1`);
  return Number(r.rows[0]!.revision);
}

async function collection(e: Engine, id: string, visibility: "open" | "restricted", personal: string | null = null): Promise<void> {
  await e.query(
    `INSERT INTO collections (id, display_name, visibility, personal_member_id, actor, via) VALUES ($1, $1, $2, $3, 'ops', 'cli')`,
    [id, visibility, personal],
  );
}

for (const { name, open } of storageEngines(process.env.MEMRAIN_TEST_POSTGRES_URL)) describe(`migration 218 collections (${name})`, () => {
  // Value: protects=218 writing nothing but access_state (legacy, revision 1), reverting cleanly (no table, column,
  // trigger or function left) and reapplying; the down refusing while the brain reads through collections;
  // fails_when=218 seeds data, the down leaves sources.collection_id or a trigger behind, or rolls back a live switch.
  it("adds the tables in legacy mode, reverts and reapplies", async () => {
    const db = await open();
    const e = db.storage.engine();
    try {
      expect(Math.max(...discoverMigrations().map((m) => m.id))).toBe(227);
      // 219 (the connect placement columns), 220 (no-op updates skip the bump) and 221 (the legacy lists dropped; it
      // switched this empty brain) sit on top; 218 reverts once they are gone.
      await revertMigration(e, 227);
      await revertMigration(e, 226);
      await revertMigration(e, 225);
      await revertMigration(e, 224);
      await revertMigration(e, 223);
      await revertMigration(e, 222);
      await revertMigration(e, 221);
      await revertMigration(e, 220);
      await revertMigration(e, 219);
      expect((await e.query(`SELECT id, model, revision::text AS revision, switched_at FROM access_state`)).rows)
        .toEqual([{ id: 1, model: "legacy", revision: "1", switched_at: null }]);
      for (const t of ["collections", "collection_grants", "credential_scopes", "collection_audit"]) {
        expect((await e.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${t}`)).rows[0]!.n).toBe(0);
      }
      await e.query(`UPDATE access_state SET model = 'collections'`);
      await expect(revertMigration(e, 218)).rejects.toThrow("reads through collections");
      await e.query(`UPDATE access_state SET model = 'legacy'`);

      await revertMigration(e, 218);
      for (const t of ["collections", "collection_grants", "credential_scopes", "collection_audit", "access_state"]) {
        await expect(e.query(`SELECT 1 FROM ${t}`)).rejects.toThrow();
      }
      await expect(e.query(`SELECT collection_id FROM sources`)).rejects.toThrow();
      const left = await e.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM pg_trigger WHERE NOT tgisinternal AND tgname LIKE 'memrain\\_access\\_%' OR tgname LIKE 'memrain\\_collection\\_%'`,
      );
      expect(left.rows[0]!.n).toBe(0);
      const fns = await e.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM pg_proc WHERE proname IN ('memrain_access_bump', 'memrain_source_holders', 'memrain_check_placement', 'memrain_collection_guard_personal')`,
      );
      expect(fns.rows[0]!.n).toBe(0);
      // Sources still register without the column.
      await registerSource(e, { id: "after-down", kind: "other", pathPrefix: "/after-down" });

      expect((await runMigrations(e)).applied.map((m) => m.id)).toEqual([218, 219, 220, 221, 222, 223, 224, 225, 226, 227]);
      expect((await runMigrations(e)).applied).toEqual([]);
      expect(await revision(e)).toBe(1);
    } finally { await db.close(); }
  });

  // Value: protects=every write that changes who reads what bumps access_state.revision in its own transaction,
  // the owner_reads_members and owner config rows included (F3), and an unrelated config row does not; and every
  // table the collections resolver reads carries the bump trigger; fails_when=a trigger is missing or fires on the
  // wrong table, so a cached read set would outlive the change it depends on.
  it("bumps the revision on every access input", async () => {
    const db = await open();
    const e = db.storage.engine();
    try {
      await registerSource(e, { id: "s1", kind: "other", pathPrefix: "/s1" });
      await registerSource(e, { id: "p-alice", kind: "other", pathPrefix: "/p-alice" });
      await seedMember(e, "alice", {}, OPS);
      await e.query(`INSERT INTO groups (id) VALUES ('gg')`);
      await e.query(`INSERT INTO access_tokens (name, token_hash, scopes) VALUES ('k', 'h-k', ARRAY['read'])`);
      await e.query(`INSERT INTO oauth_clients (client_id, client_name) VALUES ('c', 'C')`);
      await collection(e, "work", "restricted");

      const writes: Array<[string, string]> = [
        ["collections insert", `INSERT INTO collections (id, display_name, visibility, actor, via) VALUES ('other', 'Other', 'open', 'ops', 'cli')`],
        ["collections update", `UPDATE collections SET visibility = 'open' WHERE id = 'work'`],
        ["collection_grants", `INSERT INTO collection_grants (collection_id, grantee_kind, grantee_id, actor, via) VALUES ('work', 'token', 'k', 'ops', 'cli')`],
        ["credential_scopes", `INSERT INTO credential_scopes (credential_kind, credential_id, mode, actor, via) VALUES ('token', 'k', 'all_open', 'ops', 'cli')`],
        ["group_members", `INSERT INTO group_members (group_id, member_id) VALUES ('gg', 'alice')`],
        ["member_sources", `INSERT INTO member_sources (source_id, member_id, kind) VALUES ('s1', 'alice', 'mailbox')`],
        ["members.status", `UPDATE members SET status = 'disabled' WHERE id = 'alice'`],
        ["members.personal_source_id", `UPDATE members SET personal_source_id = 'p-alice' WHERE id = 'alice'`],
        ["sources insert", `INSERT INTO sources (id, kind, path_prefix) VALUES ('s2', 'other', '/s2')`],
        ["sources.collection_id", `UPDATE sources SET collection_id = 'other' WHERE id = 's2'`],
        ["sources.archived", `UPDATE sources SET archived = true WHERE id = 's2'`],
        ["sources.owner_only", `UPDATE sources SET owner_only = true WHERE id = 's2'`],
        ["sources.kind", `UPDATE sources SET kind = 'vault' WHERE id = 's2'`],
        ["access_tokens.member_id", `UPDATE access_tokens SET member_id = 'alice' WHERE name = 'k'`],
        ["oauth_clients.member_id", `UPDATE oauth_clients SET member_id = 'alice' WHERE client_id = 'c'`],
        ["config owner_reads_members insert", `INSERT INTO config (key, value) VALUES ('access.owner_reads_members', '1')`],
        ["config owner_reads_members update", `UPDATE config SET value = '0' WHERE key = 'access.owner_reads_members'`],
        ["config owner_reads_members delete", `DELETE FROM config WHERE key = 'access.owner_reads_members'`],
        ["config owner_member", `INSERT INTO config (key, value) VALUES ('access.owner_member', 'alice')`],
        ["collection_grants delete", `DELETE FROM collection_grants`],
      ];
      for (const [what, sql] of writes) {
        const before = await revision(e);
        await e.query(sql);
        expect({ what, bumped: (await revision(e)) > before }).toEqual({ what, bumped: true });
      }
      // Bumped once per transaction, at commit: a long transaction holds no lock on access_state until it ends.
      const once = await revision(e);
      await e.transaction(async (tx) => {
        await tx.query(`INSERT INTO group_members (group_id, member_id) SELECT 'gg', id FROM members WHERE id <> 'alice'`);
        await tx.query(`UPDATE sources SET archived = false WHERE id = 's2'`);
        await tx.query(`INSERT INTO config (key, value) VALUES ('access.owner_reads_members', '1')`);
      });
      expect(await revision(e)).toBe(once + 1);

      // Not an access input: no bump.
      const before = await revision(e);
      await e.query(`INSERT INTO config (key, value) VALUES ('search.unrelated', 'x')`);
      await e.query(`UPDATE sources SET path_prefix = '/s2b' WHERE id = 's2'`);
      expect(await revision(e)).toBe(before);

      // Guard: every table the resolver reads carries the bump trigger.
      const bumped = await e.query<{ t: string }>(
        `SELECT DISTINCT c.relname AS t FROM pg_trigger tg JOIN pg_class c ON c.oid = tg.tgrelid JOIN pg_proc p ON p.oid = tg.tgfoid
          WHERE NOT tg.tgisinternal AND p.proname IN ('memrain_access_bump', 'memrain_access_bump_config')`,
      );
      const has = new Set(bumped.rows.map((r) => r.t));
      expect(ACCESS_INPUT_TABLES.filter((t) => !has.has(t))).toEqual([]);
    } finally { await db.close(); }
  });

  // Value: protects=I3/I4 at the database, bypassing every writer: a member's source sits only in its holder's
  // personal collection, nothing else sits in one, a personal collection is never granted to a group or to another
  // member's credential (nor to the owner's unless owner_reads_members is on), a holder change that leaves a
  // source in the wrong collection fails at commit, and a deleted group takes its grants with it;
  // fails_when=a raw UPDATE, INSERT or handover commits a placement the writers would refuse.
  it("refuses placements and grants that would cross a member's personal collection", async () => {
    const db = await open();
    const e = db.storage.engine();
    try {
      // The triggers as 218 left them, on a brain still in legacy mode (221 switches an empty brain).
      await revertMigration(e, 227);
      await revertMigration(e, 226);
      await revertMigration(e, 225);
      await revertMigration(e, 224);
      await revertMigration(e, 223);
      await revertMigration(e, 222);
      await revertMigration(e, 221);
      await registerSource(e, { id: "person-alice", kind: "other", pathPrefix: "/person-alice" });
      await registerSource(e, { id: "person-bob", kind: "other", pathPrefix: "/person-bob" });
      await registerSource(e, { id: "team", kind: "other", pathPrefix: "/team" });
      await registerSource(e, { id: "loose", kind: "other", pathPrefix: "/loose" });
      await seedMember(e, "alice", { personalSource: "person-alice" }, OPS);
      await seedMember(e, "bob", { personalSource: "person-bob" }, OPS);
      await collection(e, "work", "open");
      await collection(e, "personal-alice", "restricted", "alice");
      await collection(e, "personal-bob", "restricted", "bob");
      await e.query(`INSERT INTO access_tokens (name, token_hash, scopes, member_id) VALUES ('alice-key', 'h-a', ARRAY['read'], 'alice')`);
      await e.query(`INSERT INTO access_tokens (name, token_hash, scopes, member_id) VALUES ('bob-key', 'h-b', ARRAY['read'], 'bob')`);
      await e.query(`INSERT INTO access_tokens (name, token_hash, scopes) VALUES ('owner-key', 'h-o', ARRAY['read'])`);
      await e.query(`INSERT INTO groups (id) VALUES ('sales')`);

      // I3: a held source sits only in its holder's personal collection.
      await expect(e.query(`UPDATE sources SET collection_id = 'work' WHERE id = 'person-alice'`)).rejects.toThrow("collection_guard");
      await expect(e.query(`UPDATE sources SET collection_id = 'personal-bob' WHERE id = 'person-alice'`)).rejects.toThrow("collection_guard");
      await e.query(`UPDATE sources SET collection_id = 'personal-alice' WHERE id = 'person-alice'`);
      await expect(e.query(`UPDATE sources SET collection_id = 'personal-alice' WHERE id = 'team'`)).rejects.toThrow("collection_guard");
      await expect(e.query(`INSERT INTO sources (id, kind, path_prefix, collection_id) VALUES ('new', 'other', '/new', 'personal-bob')`))
        .rejects.toThrow("collection_guard");
      await e.query(`UPDATE sources SET collection_id = 'work' WHERE id IN ('team', 'loose')`);

      // A holder change that leaves the source in an open collection fails at commit (deferred).
      await expect(e.query(`INSERT INTO member_sources (source_id, member_id, kind) VALUES ('loose', 'alice', 'mailbox')`))
        .rejects.toThrow("collection_guard");
      await expect(e.query(`UPDATE members SET personal_source_id = 'team' WHERE id = 'bob'`)).rejects.toThrow("collection_guard");
      await expect(e.query(
        `INSERT INTO member_handovers (id, member_id, policy, recipient_member_id, personal_source_id, group_id, plan_hash, applied_digest, actor, via)
         VALUES ('mh_0123456789abcdef', 'alice', 'transfer', 'bob', 'person-alice', 'mh-x', $1, 'd', 'ops', 'cli')`,
        ["a".repeat(64)],
      )).rejects.toThrow("collection_guard");
      // Inside one transaction the writer's order (holder change, then the move) commits.
      await e.transaction(async (tx) => {
        await tx.query(`INSERT INTO member_sources (source_id, member_id, kind) VALUES ('loose', 'alice', 'mailbox')`);
        await tx.query(`UPDATE sources SET collection_id = NULL WHERE id = 'loose'`);
      });

      // I4: personal collections are never granted to a group or to another member's credential.
      const grant = (c: string, kind: string, id: string) => e.query(
        `INSERT INTO collection_grants (collection_id, grantee_kind, grantee_id, actor, via) VALUES ($1, $2, $3, 'ops', 'cli')`, [c, kind, id]);
      await expect(grant("personal-alice", "group", "sales")).rejects.toThrow("collection_guard");
      await expect(grant("personal-alice", "token", "bob-key")).rejects.toThrow("collection_guard");
      await expect(grant("personal-alice", "token", "nobody")).rejects.toThrow("collection_guard");
      await expect(grant("personal-alice", "token", "owner-key")).rejects.toThrow("collection_guard");
      await grant("personal-alice", "token", "alice-key");
      await e.query(`INSERT INTO config (key, value) VALUES ('access.owner_reads_members', '1')`);
      await grant("personal-alice", "token", "owner-key");
      await grant("work", "group", "sales");

      // Rebinding a credential to another member drops its grants of personal collections that are not the new member's.
      await e.query(`UPDATE access_tokens SET member_id = 'bob' WHERE name = 'alice-key'`);
      expect((await e.query(`SELECT collection_id FROM collection_grants WHERE grantee_id = 'alice-key'`)).rows).toEqual([]);

      // A collection never becomes, or stops being, someone's personal collection.
      await expect(e.query(`UPDATE collections SET personal_member_id = NULL WHERE id = 'personal-alice'`)).rejects.toThrow("collection_guard");
      await expect(e.query(`UPDATE collections SET personal_member_id = 'bob' WHERE id = 'work'`)).rejects.toThrow("collection_guard");

      // A deleted group takes its grants with it: a group recreated under the same id starts with none.
      await e.query(`DELETE FROM groups WHERE id = 'sales'`);
      expect((await e.query(`SELECT 1 FROM collection_grants WHERE grantee_kind = 'group'`)).rows).toEqual([]);
    } finally { await db.close(); }
  });

  // Value: protects=F5: removing a member is a soft status change, so ON DELETE RESTRICT on personal_member_id is
  // never hit by the product and a removed member's personal collection (and what sits in it) stays put, while a
  // hard DELETE of the member is refused; fails_when=removeMember starts deleting the row, or the FK stops guarding.
  it("keeps a removed member's personal collection; a hard delete is refused", async () => {
    const db = await open();
    const e = db.storage.engine();
    try {
      // The triggers as 218 left them, on a brain still in legacy mode (221 switches an empty brain).
      await revertMigration(e, 227);
      await revertMigration(e, 226);
      await revertMigration(e, 225);
      await revertMigration(e, 224);
      await revertMigration(e, 223);
      await revertMigration(e, 222);
      await revertMigration(e, 221);
      await registerSource(e, { id: "person-alice", kind: "other", pathPrefix: "/person-alice" });
      await seedMember(e, "alice", { personalSource: "person-alice" }, OPS);
      await seedMember(e, "bob", {}, OPS);
      await collection(e, "personal-alice", "restricted", "alice");
      await e.query(`UPDATE sources SET collection_id = 'personal-alice' WHERE id = 'person-alice'`);
      const before = await revision(e);
      await removeMember(e, "alice", OPS);
      expect(await revision(e)).toBeGreaterThan(before);
      expect((await e.query(`SELECT status FROM members WHERE id = 'alice'`)).rows).toEqual([{ status: "removed" }]);
      expect((await e.query(`SELECT collection_id FROM sources WHERE id = 'person-alice'`)).rows).toEqual([{ collection_id: "personal-alice" }]);
      await expect(e.query(`DELETE FROM members WHERE id = 'alice'`)).rejects.toThrow();
    } finally { await db.close(); }
  });
});
