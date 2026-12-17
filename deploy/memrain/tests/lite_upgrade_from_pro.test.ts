/**
 * A Pro v0.61 brain (migration 223, already on collections) opened by this
 * build: the migrator applies only 224 to 227 (Pro's own later migrations), the
 * legacy switch never runs, and a credential reads exactly what it read
 * before. A Pro team (three members, a group grant, personal collections, a folder rule, a queued offboarding)
 * keeps its isolation, grows no further, and the doctor names the offboarding
 * Lite will not run. PGLite always; Postgres too when MEMRAIN_TEST_POSTGRES_URL
 * is set.
 */
import { describe, expect, it, setDefaultTimeout } from "bun:test";
import { createHash } from "node:crypto";
import { storageEngines } from "./helpers/storage-engines.ts";
import { groupReads, readsExactly } from "./helpers/collections.ts";
import { revertMigration, runMigrations } from "../src/core/migrate.ts";
import { registerSource } from "../src/core/sources.ts";
import { OAuthProvider } from "../src/core/oauth-provider.ts";
import { effectiveReadSourceIds, type AuthInfo } from "../src/core/auth-info.ts";
import { seedGroup, seedGroupMember, seedMember } from "./helpers/member-seed.ts";
import { addMember, enableMember, MemberError, type MemberActor } from "../src/core/members.ts";
import { setOwner } from "../src/core/brain-owner.ts";
import { addRule } from "../src/core/folder-rules.ts";
import { putPage } from "../src/core/pages.ts";
import { dispatchTool } from "../src/mcp/dispatch.ts";
import { checkQueuedOffboard } from "../src/core/doctor-access.ts";

setDefaultTimeout(90_000);

const sha256 = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");
const TOKEN = "memrain_fixture_pro_pat";
const OPS: MemberActor = { actor: "ops", via: "cli" };

async function code(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e) {
    if (e instanceof MemberError) return e.code;
    throw e;
  }
  return "no error";
}

for (const { name, open } of storageEngines(process.env.MEMRAIN_TEST_POSTGRES_URL)) describe(`Pro brain at 223 under this build (${name})`, () => {
  // Value: protects=a Pro database moves to Lite without a migration and without a change in what a credential
  // reads; fails_when=a Lite-only migration lands, or the switch hook touches a brain already on collections;
  // why_new=Lite and Pro share one schema from this release on; seam=none
  it("applies only 224 to 227 and a credential reads the same sources", async () => {
    const db = await open();
    const e = db.storage.engine();
    try {
      await revertMigration(e, 227);
      await revertMigration(e, 226);
      await revertMigration(e, 225);
      await revertMigration(e, 224);
      expect((await e.query<{ id: number }>(`SELECT max(id)::int AS id FROM migrations`)).rows[0]!.id).toBe(223);
      await registerSource(e, { id: "work", kind: "other", pathPrefix: "/work" });
      await e.query(`INSERT INTO pages (slug, type, title, content_hash, markdown_body, source_id) VALUES ('work/plan', 'note', 'Plan', 'h1', 'Plan.', 'work')`);
      await e.query(
        `INSERT INTO access_tokens (name, token_hash, scopes, permissions) VALUES ('pro-pat', $1, ARRAY['read'], '{"source_id":["default","work"]}'::jsonb)`,
        [sha256(TOKEN)],
      );
      await readsExactly(e, { kind: "token", id: "pro-pat" }, ["work"]);
      const provider = new OAuthProvider({ engine: e });
      const before = effectiveReadSourceIds(await provider.verifyAccessToken(TOKEN));
      const state = async () => (await e.query(`SELECT model, revision::text AS revision, switched_by FROM access_state`)).rows;
      const stateBefore = await state();

      expect((await runMigrations(e)).applied.map((m) => m.id)).toEqual([224, 225, 226, 227]);
      expect(effectiveReadSourceIds(await provider.verifyAccessToken(TOKEN))).toEqual(before);
      expect(before).toEqual(["work"]);
      expect(await state()).toEqual(stateBefore);
      expect((await e.query(`SELECT 1 FROM collection_audit WHERE actor = 'legacy-access-switch'`)).rows).toEqual([]);
    } finally { await db.close(); }
  });

  // Value: protects=a Pro team brain opened by Lite keeps every member's personal source closed to the others and
  // cannot grow; fails_when=Lite drops the isolation with the team surfaces, lets a fourth member in, or the queued
  // offboarding vanishes without a word; why_new=Lite removed the team writers but keeps reading Pro's rows.
  it("a Pro team stays isolated, takes no new member, and doctor names the queued offboarding", async () => {
    const db = await open();
    const e = db.storage.engine();
    try {
      for (const id of ["team", "person-alice", "person-bob", "person-ora"]) await registerSource(e, { id, kind: "vault", pathPrefix: `/${id}` });
      await seedMember(e, "alice", { personalSource: "person-alice" });
      await seedMember(e, "bob", { personalSource: "person-bob" });
      await seedMember(e, "ora", { personalSource: "person-ora" });
      await setOwner(e, "ora");
      await seedGroup(e, "staff");
      await groupReads(e, "staff", ["team"]);
      for (const m of ["alice", "bob", "ora"]) await seedGroupMember(e, "staff", m);
      await addRule(e, { source: "team", prefix: "board/", readers: ["member:ora"] }, { actor: "ops", via: "cli" });
      await e.query(`INSERT INTO jobs (id, kind, payload) VALUES ('job-offboard-bob', 'member_offboard', '{"member_id":"bob","action":"apply"}'::jsonb)`);
      await putPage(db.storage, { slug: "notes/alice-plan", markdown_body: "Alice plans a quiet move", source_id: "person-alice" });
      await putPage(db.storage, { slug: "notes/team-plan", markdown_body: "The team plan", source_id: "team" });
      // Each member's own source sits in its personal collection; the owner's own is nobody else's to hold.
      const placed = await e.query<{ id: string; collection_id: string | null }>(
        `SELECT id, collection_id FROM sources WHERE id IN ('person-alice', 'person-bob') ORDER BY id`);
      expect(placed.rows).toEqual([{ id: "person-alice", collection_id: "personal-alice" }, { id: "person-bob", collection_id: "personal-bob" }]);

      expect((await runMigrations(e)).applied).toEqual([]);

      const as = (memberId: string, sources?: string[]): AuthInfo => ({
        token: `t-${memberId}`, clientId: memberId, scopes: ["read"], isPublic: false, memberId,
        ...(sources ? { sourceId: sources[0], allowedSources: sources } : {}),
      });
      const readable = async (slug: string, who: AuthInfo) =>
        (await dispatchTool(db.storage, { name: "page_get", arguments: { slug } }, { authInfo: who })).isError !== true;
      expect(await readable("notes/alice-plan", as("alice", ["person-alice", "team"]))).toBe(true);
      expect(await readable("notes/alice-plan", as("bob", ["person-bob", "team"]))).toBe(false);
      expect(await readable("notes/alice-plan", as("ora"))).toBe(false);
      expect(await readable("notes/team-plan", as("bob", ["person-bob", "team"]))).toBe(true);

      expect(await code(addMember(e, "dave", {}, OPS))).toBe("lite_single_member");
      await seedMember(e, "eve", { status: "disabled" });
      expect(await code(enableMember(e, "eve", OPS))).toBe("lite_single_member");

      const check = await checkQueuedOffboard(e);
      expect(check.status).toBe("warn");
      expect(check.detail).toContain("bob");
    } finally { await db.close(); }
  });
});
