/**
 * The owner's own connector sources stay capped at `flag` under a strict
 * external gate once a second member is enabled: a source the operator
 * connected from /admin (every account on it has no member) and no member
 * holds is the owner's. A member's connector or personal source never is.
 */
import { afterEach, describe, expect, it, setDefaultTimeout } from "bun:test";
import { storageEngines } from "./helpers/storage-engines.ts";
import { registerSource } from "../src/core/sources.ts";
import { disableMember, removeMember } from "../src/core/members.ts";
import { setOwner } from "../src/core/brain-owner.ts";
import { ensureMemberSource } from "../src/core/member-sources.ts";
import { documentGateMode } from "../src/core/write-gate-index.ts";
import { isOwnerConnectorSource } from "../src/core/owner-identity.ts";
import type { Engine } from "../src/core/engine/interface.ts";
import { seedMember } from "./helpers/member-seed.ts";

setDefaultTimeout(60_000);

const OPS = { actor: "ops", via: "cli" } as const;
const saved = process.env.MEMRAIN_WRITE_GATE_EXTERNAL;
afterEach(() => {
  if (saved === undefined) delete process.env.MEMRAIN_WRITE_GATE_EXTERNAL;
  else process.env.MEMRAIN_WRITE_GATE_EXTERNAL = saved;
});

async function account(e: Engine, source: string, member: string | null, label: string): Promise<void> {
  await e.query(
    `INSERT INTO connector_accounts (id, source_id, provider, principal_ref, member_id, account_label)
     VALUES (gen_random_uuid(), $1, 'google', $2, $3, $4)`,
    [source, member === null ? "admin:operator" : `member:${member}`, member, label],
  );
}

for (const engine of storageEngines(process.env.MEMRAIN_TEST_POSTGRES_URL)) describe(`owner connector gate (${engine.name})`, () => {
  // Value: protects=the owner's /admin-connected mail is flagged, never held, on a brain with a second
  // enabled member; fails_when=the owner rule falls back to "only enabled member" and the owner's new
  // mail is quarantined, or a member-held source is treated as the owner's.
  it("caps the owner's /admin-connected source at flag with two enabled members", async () => {
    const db = await engine.open();
    const e = db.storage.engine();
    try {
      process.env.MEMRAIN_WRITE_GATE_EXTERNAL = "quarantine";
      await registerSource(e, { id: "owner-mail", kind: "mailbox", pathPrefix: "/owner-mail" });
      await registerSource(e, { id: "mixed-mail", kind: "mailbox", pathPrefix: "/mixed-mail" });
      await registerSource(e, { id: "gone-mail", kind: "mailbox", pathPrefix: "/gone-mail" });
      await registerSource(e, { id: "no-account", kind: "mailbox", pathPrefix: "/no-account" });
      await seedMember(e, "ora", { createPersonalSource: true }, OPS);
      await seedMember(e, "zoe", { createPersonalSource: true }, OPS);
      await seedMember(e, "gone", { personalSource: "gone-mail" }, OPS);
      await disableMember(e, "gone", OPS);
      await setOwner(e, "ora");
      const held = await e.transaction((tx) => ensureMemberSource(tx, "zoe", "mailbox"));

      await account(e, "owner-mail", null, "ora@example.test");
      await account(e, held, "zoe", "zoe@example.test");
      await account(e, "mixed-mail", null, "shared@example.test");
      await account(e, "mixed-mail", "zoe", "zoe2@example.test");
      await account(e, "gone-mail", null, "gone@example.test");

      expect(await documentGateMode(e, "external", "owner-mail")).toBe("flag");
      expect(await documentGateMode(e, "external", held)).toBe("quarantine");
      expect(await documentGateMode(e, "external", "mixed-mail")).toBe("quarantine");
      expect(await documentGateMode(e, "external", "gone-mail")).toBe("quarantine");
      expect(await documentGateMode(e, "external", "no-account")).toBe("quarantine");
      expect(await isOwnerConnectorSource(e, "owner-mail")).toBe(true);

      await disableMember(e, "ora", OPS);
      expect(await documentGateMode(e, "external", "owner-mail")).toBe("quarantine");
    } finally {
      await db.close();
    }
  });

  // Value: protects=a disabled member's source never gets the owner's cap; fails_when=the "owner is the only enabled
  // member" shortcut returns true before asking whether a disabled member holds the source.
  it("never caps a disabled member's personal source while the owner is the only enabled member", async () => {
    const db = await engine.open();
    const e = db.storage.engine();
    try {
      process.env.MEMRAIN_WRITE_GATE_EXTERNAL = "quarantine";
      await registerSource(e, { id: "owner-mail", kind: "mailbox", pathPrefix: "/owner-mail" });
      await registerSource(e, { id: "gone-mail", kind: "mailbox", pathPrefix: "/gone-mail" });
      await seedMember(e, "ora", { createPersonalSource: true }, OPS);
      await seedMember(e, "gone", { personalSource: "gone-mail" }, OPS);
      await disableMember(e, "gone", OPS);
      await setOwner(e, "ora");
      await account(e, "owner-mail", null, "ora@example.test");
      await account(e, "gone-mail", null, "gone@example.test");

      expect(await documentGateMode(e, "external", "owner-mail")).toBe("flag");
      expect(await documentGateMode(e, "external", "gone-mail")).toBe("quarantine");
    } finally {
      await db.close();
    }
  });

  // Value: protects=a removed member's personal source never gets the owner's cap; removal keeps the member's
  // personal_source_id, so the source stays named as theirs; fails_when=the "someone else names this source" check
  // skips removed members and, with the owner left as the only enabled member, outside mail on the leaver's source
  // drops from quarantine to flag.
  it("never caps a removed member's personal source while the owner is the only enabled member", async () => {
    const db = await engine.open();
    const e = db.storage.engine();
    try {
      process.env.MEMRAIN_WRITE_GATE_EXTERNAL = "quarantine";
      await registerSource(e, { id: "left-mail", kind: "mailbox", pathPrefix: "/left-mail" });
      await seedMember(e, "ora", { createPersonalSource: true }, OPS);
      await seedMember(e, "left", { personalSource: "left-mail" }, OPS);
      await removeMember(e, "left", OPS);
      await setOwner(e, "ora");
      await account(e, "left-mail", null, "left@example.test");
      expect((await e.query(`SELECT personal_source_id FROM members WHERE id = 'left'`)).rows).toEqual([{ personal_source_id: "left-mail" }]);

      expect(await isOwnerConnectorSource(e, "left-mail")).toBe(false);
      expect(await documentGateMode(e, "external", "left-mail")).toBe("quarantine");
    } finally {
      await db.close();
    }
  });
});
