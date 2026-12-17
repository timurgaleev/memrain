/**
 * Collections writers (core/collections.ts): dormant while access_state says
 * legacy, and in collections mode every change runs preview, step-up,
 * expected revision, apply and audit, with the member rules checked before the
 * database guard would have to.
 */
import { describe, expect, it, setDefaultTimeout } from "bun:test";
import { revertMigration } from "../src/core/migrate.ts";
import { createHash } from "node:crypto";
import { storageEngines } from "./helpers/storage-engines.ts";
import { registerSource } from "../src/core/sources.ts";
import { bindCredential, type MemberActor } from "../src/core/members.ts";
import { ensureMemberSource } from "../src/core/member-sources.ts";
import {
  applyCreationScope,
  CollectionError,
  createCollection,
  grantCollection,
  placeSource,
  revokeCollection,
  setCollectionVisibility,
  setCredentialMode,
  type WideningOpts,
} from "../src/core/collections.ts";
import type { Engine } from "../src/core/engine/interface.ts";
import type { Storage } from "../src/core/storage.ts";
import { seedMember } from "./helpers/member-seed.ts";

setDefaultTimeout(60_000);

const OPS: MemberActor = { actor: "ops", via: "cli" };
const CLI = { actor: "ops", via: "cli" } as const;
const ADMIN = { actor: "ops", via: "admin_api" } as const;

async function code(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e) {
    if (e instanceof CollectionError) return e.code;
    throw e;
  }
  return "no error";
}

async function revision(e: Engine): Promise<number> {
  return Number((await e.query<{ r: string }>(`SELECT revision::text AS r FROM access_state`)).rows[0]!.r);
}

async function mintToken(e: Engine, name: string, source: string | null, member?: string): Promise<string> {
  const token = `memrain_test_${name}`;
  await e.query(
    `INSERT INTO access_tokens (name, token_hash, scopes, permissions) VALUES ($1, $2, ARRAY['read','write'], $3::jsonb)`,
    [name, createHash("sha256").update(token).digest("hex"), source === null ? {} : { source_id: source }],
  );
  if (member !== undefined) await bindCredential(e, member, { kind: "token", id: name }, OPS);
  return token;
}

/** Owner tom, members alice and bob (alice in group team), a few kinds of source, owner and member keys. */
async function brain(storage: Storage): Promise<Engine> {
  const e = storage.engine();
  // The brain as the switch found it: built before collections (221 switched the empty template; take it back off).
  await revertMigration(e, 227);
  await revertMigration(e, 226);
  await revertMigration(e, 225);
  await revertMigration(e, 224);
  await revertMigration(e, 223);
  await revertMigration(e, 222);
  await revertMigration(e, 221);
  for (const [id, kind] of [
    ["notes", "vault"], ["wiki", "vault"], ["mail", "mailbox"], ["arch", "vault"], ["calls", "transcript"],
    ["person-alice", "other"], ["person-bob", "other"],
  ] as const) await registerSource(e, { id, kind, pathPrefix: `/${id}` });
  await registerSource(e, { id: "default", kind: "other", pathPrefix: "/default" });
  await e.query(`UPDATE sources SET owner_only = true WHERE id = 'mail'`);
  await e.query(`UPDATE sources SET archived = true WHERE id = 'arch'`);
  await seedMember(e, "tom", {}, OPS);
  await e.query(`INSERT INTO config (key, value) VALUES ('access.owner_member', 'tom')`);
  await seedMember(e, "alice", { personalSource: "person-alice" }, OPS);
  await seedMember(e, "bob", { personalSource: "person-bob" }, OPS);
  await e.query(`INSERT INTO groups (id) VALUES ('team')`);
  await e.query(`INSERT INTO group_members (group_id, member_id) VALUES ('team', 'alice')`);
  await mintToken(e, "owner-all", "default");
  await mintToken(e, "owner-sel", "default", "tom");
  await mintToken(e, "alice-key", "person-alice", "alice");
  await mintToken(e, "bob-key", "person-bob", "bob");
  return e;
}

/** Flip to collections mode the way only the switch will, for the writers' own tests. */
async function collectionsMode(e: Engine): Promise<void> {
  await e.query(`UPDATE access_state SET model = 'collections'`);
  await e.query(
    `INSERT INTO collections (id, display_name, visibility, actor, via) VALUES ('personal', 'Personal', 'open', 'ops', 'migration'),
            ('work', 'Work', 'restricted', 'ops', 'migration')`,
  );
  await e.query(`INSERT INTO credential_scopes (credential_kind, credential_id, mode, actor, via) VALUES ('token', 'owner-all', 'all_open', 'ops', 'migration')`);
  // A credential reads through collections only with a scope row (core/collection-access.ts); owner-sel reads only its grants.
  await e.query(`INSERT INTO credential_scopes (credential_kind, credential_id, mode, actor, via) VALUES ('token', 'owner-sel', 'selected', 'ops', 'migration')`);
}

const apply = async (e: Engine, extra: Partial<WideningOpts> = {}): Promise<WideningOpts> =>
  ({ dryRun: false, who: CLI, expectedRevision: await revision(e), ...extra });

for (const { name, open } of storageEngines(process.env.MEMRAIN_TEST_POSTGRES_URL)) describe(`collections writers (${name})`, () => {
  // Value: protects=C1 is dormant: while access_state says legacy every writer refuses to apply
  // (access_model_legacy) and writes nothing, a dry run still previews, and the creation scope records nothing;
  // fails_when=a writer applies before the switch, so a collection could widen a read nobody previewed.
  it("refuses every apply in legacy mode and still previews", async () => {
    const db = await open();
    try {
      const e = await brain(db.storage);
      const before = await revision(e);
      const opts = { dryRun: false, who: CLI, expectedRevision: before, stepUpFresh: true } as const;
      expect(await code(createCollection(e, { id: "work", displayName: "Work", visibility: "restricted" }, CLI))).toBe("access_model_legacy");
      expect(await code(placeSource(e, "notes", null, opts))).toBe("access_model_legacy");
      expect(await code(grantCollection(e, "work", { kind: "group", id: "team" }, opts))).toBe("access_model_legacy");
      expect(await code(revokeCollection(e, "work", { kind: "group", id: "team" }, opts))).toBe("access_model_legacy");
      expect(await code(setCredentialMode(e, { kind: "token", id: "owner-all" }, "all_open", opts))).toBe("access_model_legacy");
      expect(await code(setCollectionVisibility(e, "work", "open", opts))).toBe("access_model_legacy");
      const preview = await placeSource(e, "notes", null, { dryRun: true, who: CLI });
      expect(preview).toEqual({ revision: before, known: true, gain: [], lose: [] });
      expect(await e.transaction((tx) => applyCreationScope(tx, { kind: "token", id: "owner-sel" }, "all_open", CLI)))
        .toEqual({ applied: false, model: "legacy" });
      for (const t of ["collections", "collection_grants", "credential_scopes", "collection_audit"]) {
        expect((await e.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${t}`)).rows[0]!.n).toBe(0);
      }
      expect(await revision(e)).toBe(before);
    } finally { await db.close(); }
  });

  // Value: protects=the widening contract in collections mode: a preview lists exactly the credentials that gain,
  // an apply needs the preview's revision (missing or moved refuses, nothing written), an admin apply that widens
  // needs a fresh step-up, and an applied change writes one audit row and moves the revision;
  // fails_when=an apply skips the revision or step-up check, or the preview names the wrong readers.
  it("previews, then applies only with the revision and a fresh step-up", async () => {
    const db = await open();
    try {
      const e = await brain(db.storage);
      await collectionsMode(e);
      const preview = await placeSource(e, "notes", "personal", { dryRun: true, who: ADMIN });
      expect(preview.known).toBe(true);
      expect(preview.gain).toEqual([{ kind: "token", id: "owner-all", member: null, sources: ["notes"] }]);
      expect(preview.lose).toEqual([]);

      expect(await code(placeSource(e, "notes", "personal", { dryRun: false, who: CLI }))).toBe("revision_required");
      expect(await code(placeSource(e, "notes", "personal", { dryRun: false, who: CLI, expectedRevision: preview.revision - 1 }))).toBe("revision_conflict");
      expect(await code(placeSource(e, "notes", "personal", await apply(e, { who: ADMIN })))).toBe("reauth_required");
      expect((await e.query(`SELECT collection_id FROM sources WHERE id = 'notes'`)).rows).toEqual([{ collection_id: null }]);

      const done = await placeSource(e, "notes", "personal", await apply(e, { who: ADMIN, stepUpFresh: true }));
      expect(done.gain.map((g) => g.id)).toEqual(["owner-all"]);
      expect(done.revision).toBeGreaterThan(preview.revision);
      expect((await e.query(`SELECT collection_id FROM sources WHERE id = 'notes'`)).rows).toEqual([{ collection_id: "personal" }]);
      expect((await e.query(`SELECT action, collection_id, subject_source, actor, via FROM collection_audit`)).rows)
        .toEqual([{ action: "place", collection_id: "personal", subject_source: "notes", actor: "ops", via: "admin_api" }]);

      // Narrowing needs the revision but no step-up; the preview says who loses.
      const out = await placeSource(e, "notes", null, await apply(e, { who: ADMIN }));
      expect(out.lose).toEqual([{ kind: "token", id: "owner-all", member: null, sources: ["notes"] }]);

      // A credential grant and a mode change preview the same way.
      await placeSource(e, "notes", "work", await apply(e));
      expect((await grantCollection(e, "work", { kind: "token", id: "owner-sel" }, { dryRun: true, who: CLI })).gain)
        .toEqual([{ kind: "token", id: "owner-sel", member: "tom", sources: ["notes"] }]);
      const flipped = await setCredentialMode(e, { kind: "token", id: "owner-sel" }, "all_open", await apply(e));
      expect(flipped.gain).toEqual([]);
      await placeSource(e, "wiki", "personal", await apply(e));
      const opened = await setCollectionVisibility(e, "work", "open", { dryRun: true, who: CLI });
      expect(opened.gain.map((g) => `${g.id}:${g.sources.join(",")}`).sort()).toEqual(["owner-all:notes", "owner-sel:notes"]);
    } finally { await db.close(); }
  });

  // Value: protects=the writers mirror the sharing refusals (owner brain, owner-only, archived and held sources
  // never in a group-granted collection, call transcripts never in a group-granted or open one), keep personal
  // collections personal (I3/I4 with friendly codes before the trigger), and keep a member credential's grants
  // inside its member's ceiling; fails_when=a writer lets a share through that `sources share` would refuse.
  it("refuses what sharing refuses and keeps members apart", async () => {
    const db = await open();
    try {
      const e = await brain(db.storage);
      await collectionsMode(e);
      await e.query(`INSERT INTO collections (id, display_name, visibility, personal_member_id, actor, via) VALUES ('personal-alice', 'A', 'restricted', 'alice', 'ops', 'migration')`);
      await grantCollection(e, "work", { kind: "group", id: "team" }, await apply(e));
      for (const src of ["default", "mail", "arch", "calls", "person-alice"]) {
        expect({ src, code: await code(placeSource(e, src, "work", await apply(e))) }).toEqual({ src, code: "refused" });
      }
      expect(await code(placeSource(e, "calls", "personal", await apply(e)))).toBe("refused");
      expect(await code(placeSource(e, "person-alice", "personal", await apply(e)))).toBe("refused");
      expect(await code(placeSource(e, "notes", "personal-alice", await apply(e)))).toBe("refused");
      await placeSource(e, "person-alice", "personal-alice", await apply(e));
      await placeSource(e, "mail", "personal", await apply(e));

      // A group never gets a collection holding what it may not share.
      await e.query(`INSERT INTO groups (id) VALUES ('sales')`);
      expect(await code(grantCollection(e, "personal", { kind: "group", id: "sales" }, await apply(e)))).toBe("refused");
      expect(await code(grantCollection(e, "personal-alice", { kind: "group", id: "sales" }, await apply(e)))).toBe("refused");
      expect(await code(grantCollection(e, "personal-alice", { kind: "token", id: "bob-key" }, await apply(e)))).toBe("refused");
      expect(await code(grantCollection(e, "personal-alice", { kind: "token", id: "owner-sel" }, await apply(e)))).toBe("refused");
      await grantCollection(e, "personal-alice", { kind: "token", id: "alice-key" }, await apply(e));
      expect(await code(grantCollection(e, "work", { kind: "token", id: "nobody" }, await apply(e)))).toBe("not_found");
      // alice's groups hold work; bob's hold nothing, so work is outside bob's reach.
      await grantCollection(e, "work", { kind: "token", id: "alice-key" }, await apply(e));
      expect(await code(grantCollection(e, "work", { kind: "token", id: "bob-key" }, await apply(e)))).toBe("refused");
      expect(await code(setCollectionVisibility(e, "personal-alice", "open", await apply(e)))).toBe("refused");
      await placeSource(e, "calls", "work", await apply(e)).catch(() => undefined);
      await e.query(`INSERT INTO collections (id, display_name, visibility, actor, via) VALUES ('rec', 'Recordings', 'restricted', 'ops', 'migration')`);
      await placeSource(e, "calls", "rec", await apply(e));
      expect(await code(setCollectionVisibility(e, "rec", "open", await apply(e)))).toBe("refused");
      expect(await code(createCollection(e, { id: "personal-x", displayName: "X", visibility: "open" }, CLI))).toBe("invalid");
      expect((await createCollection(e, { id: "travel", displayName: "Travel", visibility: "restricted" }, CLI)).visibility).toBe("restricted");
      expect(await code(createCollection(e, { id: "travel", displayName: "Travel", visibility: "restricted" }, CLI))).toBe("exists");
    } finally { await db.close(); }
  });

  // Value: protects=F1: before the switch (legacy, no collections) adding a member and connecting a member source
  // work as before and place nothing; a source left in a non-personal collection (after a rollback) is taken out
  // of it when a member comes to hold it, so the deferred holder check never fails a member change; in collections
  // mode the source moves into its holder's personal collection;
  // fails_when=addMember or ensureMemberSource fail at commit, or a held source stays readable.
  it("settles a held source with every holder change", async () => {
    const db = await open();
    try {
      const e = await brain(db.storage);
      // Legacy, nothing placed: nothing written.
      expect(await e.transaction((tx) => ensureMemberSource(tx, "alice", "mailbox"))).toBe("m-alice-mailbox");
      await seedMember(e, "carol", { createPersonalSource: true }, OPS);
      expect((await e.query(`SELECT count(*)::int AS n FROM collections`)).rows[0]).toEqual({ n: 0 });

      // Legacy with a collection present: a source left in an open collection is taken out when a member comes to hold it.
      await e.query(`INSERT INTO collections (id, display_name, visibility, actor, via) VALUES ('personal', 'Personal', 'open', 'ops', 'migration')`);
      await registerSource(e, { id: "dana-src", kind: "other", pathPrefix: "/dana-src" });
      await e.query(`UPDATE sources SET collection_id = 'personal' WHERE id = 'dana-src'`);
      await seedMember(e, "dana", { personalSource: "dana-src" }, OPS);
      expect((await e.query(`SELECT collection_id FROM sources WHERE id = 'dana-src'`)).rows).toEqual([{ collection_id: null }]);

      // Collections mode: into the holder's personal collection.
      await e.query(`UPDATE access_state SET model = 'collections'`);
      expect(await e.transaction((tx) => ensureMemberSource(tx, "bob", "calendar"))).toBe("m-bob-calendar");
      expect((await e.query(`SELECT collection_id FROM sources WHERE id = 'm-bob-calendar'`)).rows).toEqual([{ collection_id: "personal-bob" }]);
      expect((await e.query(`SELECT visibility, personal_member_id FROM collections WHERE id = 'personal-bob'`)).rows)
        .toEqual([{ visibility: "restricted", personal_member_id: "bob" }]);
      await seedMember(e, "erin", { createPersonalSource: true }, OPS);
      expect((await e.query(`SELECT collection_id FROM sources WHERE id = 'person-erin'`)).rows).toEqual([{ collection_id: "personal-erin" }]);
    } finally { await db.close(); }
  });

  // Value: protects=a first connect failing closed when the access model is unknown; fails_when=ensureMemberSource
  // treats a missing access_state row as legacy and registers the source without settling it.
  it("refuses a member source when access_state has no row", async () => {
    const db = await open();
    try {
      const e = await brain(db.storage);
      await e.query(`DELETE FROM access_state`);
      await expect(e.transaction((tx) => ensureMemberSource(tx, "alice", "mailbox"))).rejects.toThrow("access_state has no row");
      expect((await e.query(`SELECT count(*)::int AS n FROM sources WHERE id = 'm-alice-mailbox'`)).rows[0]).toEqual({ n: 0 });
    } finally { await db.close(); }
  });

  // Value: protects=D3: a credential is born with a scope in collections mode, never silently empty: the owner's
  // default reads all open collections, a member's its own personal collection, "none" only when asked for, and a
  // re-minted name starts fresh rather than inheriting the old key's grants; legacy records nothing;
  // fails_when=a new credential reads nothing unasked, a member key gets all-open by default, or grants leak
  // from a revoked key to a new one of the same name.
  it("gives a new credential the scope its creator chose", async () => {
    const db = await open();
    try {
      const e = await brain(db.storage);
      await collectionsMode(e);
      const scope = async (id: string) => ({
        mode: (await e.query<{ mode: string }>(`SELECT mode FROM credential_scopes WHERE credential_kind = 'token' AND credential_id = $1`, [id])).rows[0]?.mode ?? null,
        grants: (await e.query<{ c: string }>(`SELECT collection_id AS c FROM collection_grants WHERE grantee_kind = 'token' AND grantee_id = $1 ORDER BY 1`, [id])).rows.map((r) => r.c),
      });
      const create = (id: string, reads: "all_open" | "personal" | "none" | undefined) =>
        e.transaction((tx) => applyCreationScope(tx, { kind: "token", id }, reads, CLI));

      expect(await create("owner-sel", undefined)).toEqual({ applied: true, mode: "all_open", grants: [] });
      expect(await scope("owner-sel")).toEqual({ mode: "all_open", grants: [] });
      expect(await create("alice-key", undefined)).toEqual({ applied: true, mode: "selected", grants: ["personal-alice"] });
      expect(await scope("alice-key")).toEqual({ mode: "selected", grants: ["personal-alice"] });
      expect(await create("bob-key", "none")).toEqual({ applied: true, mode: "selected", grants: [] });
      expect(await code(create("owner-sel", "personal"))).toBe("invalid");
      expect(await code(create("nobody", undefined))).toBe("not_found");

      // A re-minted name starts from its own choice.
      await e.query(`INSERT INTO collection_grants (collection_id, grantee_kind, grantee_id, actor, via) VALUES ('work', 'token', 'owner-sel', 'ops', 'cli')`);
      await create("owner-sel", "none");
      expect(await scope("owner-sel")).toEqual({ mode: "selected", grants: [] });
      expect((await e.query<{ n: number }>(`SELECT count(*)::int AS n FROM collection_audit WHERE action = 'credential_created'`)).rows[0]!.n).toBe(4);
    } finally { await db.close(); }
  });
});
