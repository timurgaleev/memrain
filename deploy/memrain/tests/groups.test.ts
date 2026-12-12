/**
 * Groups: sets of members a collection can be granted to (core/groups.ts,
 * core/collections.ts). Lite makes no groups; a Pro database keeps its own,
 * seeded here as Pro wrote them (tests/helpers/member-seed.ts).
 *
 * A stored group still lets its members' credentials read the group's
 * collections they are granted on the very next verification; leaving the
 * group takes it away again. A group never changes where a credential
 * writes, and the owner's own source never sits in a group's collection.
 */
import { describe, expect, it } from "bun:test";
import { createHash, randomBytes } from "node:crypto";
import { storageEngines } from "./helpers/storage-engines.ts";
import { registerSource } from "../src/core/sources.ts";
import { OAuthProvider } from "../src/core/oauth-provider.ts";
import { addMember, bindCredential, type MemberActor } from "../src/core/members.ts";
import { getGroup, listGroups } from "../src/core/groups.ts";
import { seedGroup, seedGroupLeave, seedGroupMember } from "./helpers/member-seed.ts";
import { placeSource, revokeCollection } from "../src/core/collections.ts";
import { groupReads, readsExactly, TEST_COLLECTOR } from "./helpers/collections.ts";
import type { Engine } from "../src/core/engine/interface.ts";

const OPS: MemberActor = { actor: "ops", via: "cli" };

async function mintPat(e: Engine, name: string, source: string): Promise<string> {
  const token = "memrain_" + randomBytes(24).toString("hex");
  await e.query(
    `INSERT INTO access_tokens (name, token_hash, scopes, permissions) VALUES ($1, $2, ARRAY['read','write'], $3::jsonb)`,
    [name, createHash("sha256").update(token).digest("hex"), { source_id: source }],
  );
  return token;
}

for (const { name, open } of storageEngines(process.env.MEMRAIN_TEST_POSTGRES_URL)) describe(`groups (${name})`, () => {
  it("reads a stored group with its granted sources and members", async () => {
    const db = await open();
    const e = db.storage.engine();
    try {
      await registerSource(e, { id: "sales", kind: "other", pathPrefix: "tenant:sales" });
      await addMember(e, "alice", {}, OPS);
      await seedGroup(e, "team-sales", "Sales");
      expect(await getGroup(e, "team-sales")).toMatchObject({ id: "team-sales", display_name: "Sales", sources: [], members: [] });
      await expect(groupReads(e, "team-sales", ["nope"])).rejects.toThrow();
      await groupReads(e, "team-sales", ["sales"]);
      await seedGroupMember(e, "team-sales", "alice");
      expect(await getGroup(e, "team-sales")).toMatchObject({ sources: ["sales"], members: ["alice"] });
      expect((await listGroups(e)).map(g => g.id)).toEqual(["team-sales"]);
      const rev = Number((await e.query<{ r: string }>(`SELECT revision::text AS r FROM access_state`)).rows[0]!.r);
      await revokeCollection(e, "group-team-sales", { kind: "group", id: "team-sales" }, { dryRun: false, who: TEST_COLLECTOR, expectedRevision: rev });
      expect(await getGroup(e, "team-sales")).toMatchObject({ sources: [], members: ["alice"] });
    } finally { await db.close(); }
  });

  it("the owner's source never sits in a collection a group may use", async () => {
    const db = await open();
    const e = db.storage.engine();
    try {
      await seedGroup(e, "everyone");
      await groupReads(e, "everyone", []);
      const rev = Number((await e.query<{ r: string }>(`SELECT revision::text AS r FROM access_state`)).rows[0]!.r);
      await expect(placeSource(e, "default", "group-everyone", { dryRun: false, who: TEST_COLLECTOR, expectedRevision: rev })).rejects.toThrow(/owner's own brain/);
      expect((await getGroup(e, "everyone"))!.sources).toEqual([]);
    } finally { await db.close(); }
  });

  it("membership opens the group's collection on the next request and never moves writes", async () => {
    const db = await open();
    const e = db.storage.engine();
    try {
      await registerSource(e, { id: "alice-src", kind: "other", pathPrefix: "tenant:alice" });
      await registerSource(e, { id: "sales", kind: "other", pathPrefix: "tenant:sales" });
      const provider = new OAuthProvider({ engine: e });
      await addMember(e, "alice", { personalSource: "alice-src" }, OPS);
      const token = await mintPat(e, "alice-laptop", "alice-src");
      await bindCredential(e, "alice", { kind: "token", id: "alice-laptop" }, OPS);
      await seedGroup(e, "team-sales");
      await groupReads(e, "team-sales", ["sales"]);
      // The key is granted alice's own collection and the group's (a grant needs alice in the group when it is made);
      // the group's collection is read only while alice is in the group.
      await seedGroupMember(e, "team-sales", "alice");
      await readsExactly(e, { kind: "token", id: "alice-laptop" }, ["alice-src", "sales"]);
      await seedGroupLeave(e, "team-sales", "alice");
      expect((await provider.verifyAccessToken(token)).allowedSources).toEqual(["alice-src"]);

      await seedGroupMember(e, "team-sales", "alice");
      const widened = await provider.verifyAccessToken(token);
      expect(widened.allowedSources).toEqual(["alice-src", "sales"]);
      expect(widened.sourceId).toBe("alice-src");

      await seedGroupLeave(e, "team-sales", "alice");
      expect((await provider.verifyAccessToken(token)).allowedSources).toEqual(["alice-src"]);
    } finally { await db.close(); }
  });
});
