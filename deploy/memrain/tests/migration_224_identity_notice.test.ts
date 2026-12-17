/**
 * Migration 224: connector notices may be `identity_changed`; its down deletes
 * those notices, restores the earlier kinds, and refuses unless 224 is latest.
 */
import { describe, expect, it } from "bun:test";
import { storageEngines } from "./helpers/storage-engines.ts";
import { discoverMigrations, revertMigration, runMigrations } from "../src/core/migrate.ts";
import { registerSource } from "../src/core/sources.ts";
import { createAccount } from "../src/core/connectors/accounts.ts";
import { openNotice } from "../src/core/connectors/sync-store.ts";

for (const { name, open } of storageEngines(process.env.MEMRAIN_TEST_POSTGRES_URL)) describe(`migration 224 (${name})`, () => {
  // Value: protects=the identity notice can be stored and the down removes it cleanly; fails_when=the CHECK refuses the
  // kind, or the down leaves a notice the release before cannot show; why_new=migration 224
  it("allows the identity_changed notice; its down deletes those notices and restores the kinds", async () => {
    const db = await open();
    const e = db.storage.engine();
    try {
      expect(Math.max(...discoverMigrations().map((m) => m.id))).toBe(227);
      await registerSource(e, { id: "cal", kind: "calendar", pathPrefix: "/cal" });
      const a = await createAccount(e, { sourceId: "cal", provider: "google", services: ["calendar"], principalRef: "admin:operator", accountLabel: "a@example.test" });
      await openNotice(e, a.id, "identity_changed", "renamed");
      await openNotice(e, a.id, "needs_reconnect", "reconnect");
      await revertMigration(e, 227);
      await revertMigration(e, 226);
      await revertMigration(e, 225);
      await revertMigration(e, 224);
      expect((await e.query<{ kind: string }>(`SELECT kind FROM connector_notices ORDER BY kind`)).rows).toEqual([{ kind: "needs_reconnect" }]);
      await expect(openNotice(e, a.id, "identity_changed", "renamed")).rejects.toThrow();
      expect((await runMigrations(e)).applied.map((m) => m.id)).toEqual([224, 225, 226, 227]);
      await openNotice(e, a.id, "identity_changed", "renamed");
      expect((await runMigrations(e)).applied).toEqual([]);
    } finally {
      await db.close();
    }
  });
});
