/**
 * Every reader of who-reads-what works once the per-credential lists are gone
 * (migration 221 dropped group_sources, credential_read_shared and
 * source_share_restrictions), and the drop changes no read set: each
 * credential, each member's read set and member chat, and the batched
 * readership read exactly what they read before it.
 */
import { describe, expect, it, setDefaultTimeout } from "bun:test";
import { createHash } from "node:crypto";
import { storageEngines } from "./helpers/storage-engines.ts";
import { countQueries } from "./helpers/query-count.ts";
import { collect, groupReads, readsAllOpen, readsExactly } from "./helpers/collections.ts";
import { registerSource } from "../src/core/sources.ts";
import { bindCredential, type MemberActor } from "../src/core/members.ts";
import { OAuthProvider } from "../src/core/oauth-provider.ts";
import { credentialReadSets, unreadSources } from "../src/core/unread-sources.ts";
import { narrowGroupOnlyScope } from "../src/core/read-shared.ts";
import { sourceFlagReaders } from "../src/core/source-flags.ts";
import { chatOwnerAccess } from "../src/core/chat/chat-access.ts";
import { checkOwnerOnlySources, checkSharedSources } from "../src/core/doctor-access.ts";
import { listGroups } from "../src/core/groups.ts";
import { demoLoaded } from "../src/core/demo-brain.ts";
import { memberAppSources } from "../src/core/collection-access.ts";
import { NO_SOURCE_SENTINEL } from "../src/core/auth-info.ts";
import type { Engine } from "../src/core/engine/interface.ts";
import { seedMember } from "./helpers/member-seed.ts";

setDefaultTimeout(120_000);

const OPS: MemberActor = { actor: "ops", via: "cli" };
const LEGACY = ["source_share_restriction_audit", "source_share_restrictions", "credential_read_shared", "group_sources"];

async function mintToken(e: Engine, name: string, source: string | null, member?: string): Promise<void> {
  await e.query(
    `INSERT INTO access_tokens (name, token_hash, scopes, permissions) VALUES ($1, $2, ARRAY['read','write'], $3::jsonb)`,
    [name, createHash("sha256").update(`memrain_test_${name}`).digest("hex"), source === null ? {} : { source_id: source }],
  );
  if (member !== undefined) await bindCredential(e, member, { kind: "token", id: name }, OPS);
}

/**
 * Owner tom; alice (personal person-alice) in group team; bob (personal person-bob). Collections: personal (open:
 * notes, mail), work (restricted: sp), group-team (restricted, granted to team: wiki), each member's personal one.
 */
async function brain(e: Engine): Promise<void> {
  await e.query(`UPDATE access_state SET model = 'collections' WHERE id = 1`);
  await registerSource(e, { id: "notes", kind: "other", pathPrefix: "/notes" });
  await registerSource(e, { id: "mail", kind: "mailbox", pathPrefix: "/mail" });
  await registerSource(e, { id: "sp", kind: "other", pathPrefix: "/sp" });
  await registerSource(e, { id: "wiki", kind: "other", pathPrefix: "/wiki" });
  for (const m of ["alice", "bob"]) await registerSource(e, { id: `person-${m}`, kind: "other", pathPrefix: `/person-${m}` });
  await seedMember(e, "tom", {}, OPS);
  await e.query(`INSERT INTO config (key, value) VALUES ('access.owner_member', 'tom')`);
  await seedMember(e, "alice", { personalSource: "person-alice" }, OPS);
  await seedMember(e, "bob", { personalSource: "person-bob" }, OPS);
  await e.query(`INSERT INTO groups (id) VALUES ('team')`);
  await e.query(`INSERT INTO group_members (group_id, member_id) VALUES ('team', 'alice')`);
  await collect(e, "personal", ["notes", "mail"]);
  await collect(e, "work", ["sp"], { visibility: "restricted" });
  await groupReads(e, "team", ["wiki"]);
  await mintToken(e, "owner-all", "default", "tom");
  await readsAllOpen(e, { kind: "token", id: "owner-all" });
  await mintToken(e, "owner-work", "default", "tom");
  await readsExactly(e, { kind: "token", id: "owner-work" }, ["sp"]);
  await mintToken(e, "alice-key", "person-alice", "alice");
  await readsExactly(e, { kind: "token", id: "alice-key" }, ["person-alice", "wiki"]);
  await mintToken(e, "alice-loose", null, "alice");
}

/** What every reader reads, as plain data. */
async function snapshot(e: Engine) {
  const p = new OAuthProvider({ engine: e });
  const reads = async (n: string) => (await p.verifyAccessToken(`memrain_test_${n}`)).allowedSources ?? null;
  const sets = await credentialReadSets(e);
  return {
    verifier: { ownerAll: await reads("owner-all"), ownerWork: await reads("owner-work"), alice: await reads("alice-key"), aliceLoose: await reads("alice-loose") },
    readership: sets === null ? null : sets.map((c) => ({ kind: c.kind, reads: c.reads ?? null })).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))),
    apps: { alice: await memberAppSources(e, "alice"), bob: await memberAppSources(e, "bob"), tom: await memberAppSources(e, "tom") },
  };
}

async function dropLegacy(e: Engine): Promise<void> {
  for (const t of LEGACY) await e.query(`DROP TABLE IF EXISTS ${t}`);
}

for (const { name, open } of storageEngines(process.env.MEMRAIN_TEST_POSTGRES_URL)) describe(`readers without the legacy lists (${name})`, () => {
  // Value: protects=every path that decides or shows who reads what (verifier, member read set and chat, readership,
  // flag preview, unscoped narrowing, doctor, groups, demo) runs without the dropped tables and answers from collections; fails_when=any of them still selects from a dropped table, or widens by a group.
  it("every reader works after the drop and reads from collections", async () => {
    const db = await open();
    const e = db.storage.engine();
    try {
      await brain(e);
      await dropLegacy(e);
      const p = new OAuthProvider({ engine: e });
      expect((await p.verifyAccessToken("memrain_test_owner-all")).allowedSources).toEqual(["mail", "notes"]);
      expect((await p.verifyAccessToken("memrain_test_owner-work")).allowedSources).toEqual(["sp"]);
      expect((await p.verifyAccessToken("memrain_test_alice-key")).allowedSources).toEqual(["person-alice", "wiki"]);
      // A member's key that names no source reads no source at all.
      expect((await p.verifyAccessToken("memrain_test_alice-loose")).allowedSources).toEqual([NO_SOURCE_SENTINEL]);

      expect(await credentialReadSets(e)).not.toBeNull();
      expect(await unreadSources(e)).not.toBeNull();
      expect((await sourceFlagReaders(e, "notes", "federated", true))?.known).toBe(true);

      // K3: a key that names no source never opens a mailbox through a group; only holding it does.
      expect((await narrowGroupOnlyScope(e, undefined, "alice")).closed).toContain("mail");

      expect(await memberAppSources(e, "alice")).toEqual(["person-alice", "wiki"]);
      expect((await chatOwnerAccess(e, "member:alice")).readSources).toEqual(["person-alice", "wiki"]);

      expect((await checkSharedSources(e)).detail).not.toContain("could not");
      expect((await checkOwnerOnlySources(e)).detail).not.toContain("could not");
      expect((await listGroups(e)).find((g) => g.id === "team")?.sources).toEqual(["wiki"]);
      expect(await demoLoaded(e, "alice")).toBe(false);
    } finally { await db.close(); }
  });

  // Value: protects=the acceptance gate of the C6 deploy in miniature: migration 221 changes no read set of any
  // credential, member read set or member chat, and no access revision; fails_when=221 touches an access input or a
  // reader reads differently once the tables are gone.
  it("221 changes no read set and no revision", async () => {
    const db = await open();
    const e = db.storage.engine();
    try {
      const { revertMigration, runMigrations } = await import("../src/core/migrate.ts");
      await revertMigration(e, 227);
      await revertMigration(e, 226);
      await revertMigration(e, 225);
      await revertMigration(e, 224);
      await revertMigration(e, 223);
      await revertMigration(e, 222);
      await revertMigration(e, 221);
      await brain(e);
      const rev = async () => Number((await e.query<{ r: string }>(`SELECT revision::text AS r FROM access_state`)).rows[0]!.r);
      const before = { sets: await snapshot(e), revision: await rev() };
      expect((await runMigrations(e)).applied.map((m) => m.id)).toEqual([221, 222, 223, 224, 225, 226, 227]);
      expect({ sets: await snapshot(e), revision: await rev() }).toEqual(before);
    } finally { await db.close(); }
  });

  // Value: protects=the read paths stay one statement whatever the team's size (>= 50 members): the batched readership
  // and a member key's verify cost the same with 60 members in 10 groups as with one; fails_when=a reader loops per
  // member or per group.
  it("costs the same for 60 members as for one", async () => {
    const db = await open();
    const e = db.storage.engine();
    try {
      await brain(e);
      const p = new OAuthProvider({ engine: e });
      const verifyCost = async () => (await countQueries(e, () => p.verifyAccessToken("memrain_test_alice-key"))).count;
      const readershipCost = async () => (await countQueries(e, () => credentialReadSets(e))).count;
      const small = { verify: await verifyCost(), readership: await readershipCost() };
      for (let g = 0; g < 10; g++) {
        await e.query(`INSERT INTO groups (id) VALUES ($1)`, [`g${g}`]);
        await registerSource(e, { id: `gsrc${g}`, kind: "other", pathPrefix: `/gsrc${g}` });
        await groupReads(e, `g${g}`, [`gsrc${g}`]);
      }
      for (let i = 0; i < 60; i++) {
        await seedMember(e, `m${i}`, {}, OPS);
        await e.query(`INSERT INTO group_members (group_id, member_id) VALUES ($1, $2)`, [`g${i % 10}`, `m${i}`]);
        await mintToken(e, `m${i}-key`, null, `m${i}`);
      }
      expect({ verify: await verifyCost(), readership: await readershipCost() }).toEqual(small);
    } finally { await db.close(); }
  });
});
