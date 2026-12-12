/**
 * Lite holds one member, the owner (core/members.ts assertSingleMember): an
 * add is refused while any member that is not removed exists, and an enable
 * while another member is enabled. A disable stays open, an add after a
 * removal works, and two concurrent adds leave exactly one member. PGLite
 * always; Postgres too when MEMRAIN_TEST_POSTGRES_URL is set.
 */
import { describe, expect, it } from "bun:test";
import { storageEngines } from "./helpers/storage-engines.ts";
import { seedMember } from "./helpers/member-seed.ts";
import {
  addMember,
  disableMember,
  enableMember,
  getMember,
  listMembers,
  MemberError,
  removeMember,
  type MemberActor,
} from "../src/core/members.ts";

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

for (const { name, open } of storageEngines(process.env.MEMRAIN_TEST_POSTGRES_URL)) describe(`Lite member cap (${name})`, () => {
  // Value: protects=Lite never grows a second member; fails_when=the add checks only enabled members, or the
  // refusal reads as some other error.
  it("refuses an add while one member that is not removed exists, disabled or not", async () => {
    const db = await open();
    const e = db.storage.engine();
    try {
      await addMember(e, "owner", {}, OPS);
      await expect(addMember(e, "second", {}, OPS)).rejects.toThrow(/Lite holds one member, the owner; teams need Memrain Pro/);
      await disableMember(e, "owner", OPS);
      expect(await code(addMember(e, "second", {}, OPS))).toBe("lite_single_member");
      expect(await getMember(e, "second")).toBeNull();
    } finally { await db.close(); }
  });

  // Value: protects=a Pro database's extra members stay off in Lite; fails_when=an enable checks the count before
  // the lock, or counts the member itself.
  it("refuses an enable while another member is enabled, and allows a disable", async () => {
    const db = await open();
    const e = db.storage.engine();
    try {
      await addMember(e, "owner", {}, OPS);
      await seedMember(e, "ana", { status: "disabled" });
      expect(await code(enableMember(e, "ana", OPS))).toBe("lite_single_member");
      expect((await getMember(e, "ana"))?.status).toBe("disabled");
      // The owner's own disable and enable stay open while no one else is enabled.
      expect((await disableMember(e, "owner", OPS)).status).toBe("disabled");
      expect((await enableMember(e, "ana", OPS)).status).toBe("enabled");
      expect(await code(enableMember(e, "owner", OPS))).toBe("lite_single_member");
      expect((await disableMember(e, "ana", OPS)).status).toBe("disabled");
    } finally { await db.close(); }
  });

  // Value: protects=the owner can be replaced by removing the old one first; fails_when=a removed tombstone still
  // counts as a member.
  it("allows an add after the only member was removed", async () => {
    const db = await open();
    const e = db.storage.engine();
    try {
      await addMember(e, "old-owner", {}, OPS);
      await removeMember(e, "old-owner", OPS);
      expect((await addMember(e, "new-owner", {}, OPS)).status).toBe("enabled");
      expect((await listMembers(e)).map((m) => m.id)).toEqual(["new-owner"]);
    } finally { await db.close(); }
  });

  // Value: protects=the cap holds under a race; fails_when=the check runs outside the advisory lock, so two adds
  // that start together both pass.
  it("lets exactly one of two concurrent adds through", async () => {
    const db = await open();
    const e = db.storage.engine();
    try {
      const results = await Promise.allSettled([addMember(e, "racer-a", {}, OPS), addMember(e, "racer-b", {}, OPS)]);
      expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
      const refused = results.filter((r): r is PromiseRejectedResult => r.status === "rejected");
      expect(refused).toHaveLength(1);
      expect((refused[0]!.reason as MemberError).code).toBe("lite_single_member");
      expect((await listMembers(e, { includeRemoved: true }))).toHaveLength(1);
    } finally { await db.close(); }
  });
});
