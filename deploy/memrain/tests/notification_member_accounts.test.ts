/**
 * A notification about a member's connector account tells the owner whose
 * account it is, by the member's name, never by address. The owner's own
 * accounts keep the plain sentence.
 */
import { describe, expect, it, setDefaultTimeout } from "bun:test";
import { storageEngines } from "./helpers/storage-engines.ts";
import { registerSource } from "../src/core/sources.ts";
import { ensureMemberSource } from "../src/core/member-sources.ts";
import { notificationSentence } from "../src/core/notifications/messages.ts";
import type { NotificationKind } from "../src/core/notifications/store.ts";
import type { Engine } from "../src/core/engine/interface.ts";
import { seedMember } from "./helpers/member-seed.ts";

setDefaultTimeout(60_000);

const OPS = { actor: "ops", via: "cli" } as const;
const NOW = new Date("2026-12-02T12:00:00Z");

async function account(e: Engine, source: string, member: string | null, label: string): Promise<string> {
  const r = await e.query<{ id: string }>(
    `INSERT INTO connector_accounts (id, source_id, provider, principal_ref, member_id, account_label, last_success_at)
     VALUES (gen_random_uuid(), $1, 'google', $2, $3, $4, $5) RETURNING id::text AS id`,
    [source, member === null ? "admin:operator" : `member:${member}`, member, label, new Date(NOW.getTime() - 5 * 3_600_000).toISOString()],
  );
  await e.query(`UPDATE connector_accounts SET updated_at = last_success_at, created_at = last_success_at WHERE id = $1`, [r.rows[0]!.id]);
  return r.rows[0]!.id;
}

for (const engine of storageEngines(process.env.MEMRAIN_TEST_POSTGRES_URL)) describe(`member account notifications (${engine.name})`, () => {
  // Value: protects=the owner can tell whose connector a notification is about; fails_when=a member's account
  // reads like the owner's own, or the sentence carries the account's address.
  it("names the member for a member's account and keeps the owner's sentence", async () => {
    const db = await engine.open();
    const e = db.storage.engine();
    try {
      await registerSource(e, { id: "owner-mail", kind: "mailbox", pathPrefix: "/owner-mail" });
      await seedMember(e, "zoe", { createPersonalSource: true, displayName: "Zoe" }, OPS);
      await seedMember(e, "bob", { createPersonalSource: true, displayName: "<!channel> ping" }, OPS);
      const zoeMail = await account(e, await e.transaction((tx) => ensureMemberSource(tx, "zoe", "mailbox")), "zoe", "z@example.test");
      const bobMail = await account(e, await e.transaction((tx) => ensureMemberSource(tx, "bob", "mailbox")), "bob", "b@example.test");
      const ownerMail = await account(e, "owner-mail", null, "o@example.test");
      const say = (kind: NotificationKind, ref: string, event: "alert" | "recovery" = "alert") =>
        notificationSentence(e, { kind, ref }, event, { now: NOW });

      expect(await say("connector_stalled", zoeMail)).toBe("Zoe's Gmail sync has not worked for 5 hours");
      expect(await say("connector_stalled", zoeMail, "recovery")).toBe("Zoe's Gmail sync works again");
      // A display name that is not a plain name is never sent to a chat channel; the member's id is.
      expect(await say("connector_stalled", bobMail)).toBe("bob's Gmail sync has not worked for 5 hours");
      expect(await say("needs_reconnect", zoeMail)).toBe("Zoe's Gmail needs to be reconnected");
      expect(await say("items_held", zoeMail)).toBe("Some of Zoe's Gmail items are held");
      expect(await say("deletions_held", zoeMail)).toBe("Zoe's Gmail has pages that wait to be kept or removed");
      expect(await say("deletions_held", zoeMail, "recovery")).toBe("No pages of Zoe's Gmail wait for an answer any more");

      expect(await say("access_ending", zoeMail)).toBe("Zoe's Gmail access ends soon");
      expect(await say("access_ending", ownerMail)).toBe("A connector's access ends soon");

      expect(await say("connector_stalled", ownerMail)).toBe("Gmail sync has not worked for 5 hours");
      expect(await say("needs_reconnect", ownerMail)).toBe("A connector needs to be reconnected");
      expect(await say("items_held", ownerMail)).toBe("Some connector items are held");
      expect(await say("deletions_held", ownerMail)).toBe("A connector has pages that wait to be kept or removed");
      for (const ref of [zoeMail, bobMail, ownerMail]) expect(await say("needs_reconnect", ref)).not.toContain("@");
    } finally {
      await db.close();
    }
  });
});
