/**
 * Migration 280 (the VoiceNotes link in use can be shown again): a link made before it works on without a copy, half a
 * copy is refused, and going back drops the copies and keeps every link working.
 * Value: protects=links people have already pasted into VoiceNotes; fails_when=the update or its way back changes a
 * token's hash, ends a link or needs a copy to accept it; why_new=new columns; seam=none
 */
import { describe, expect, it, setDefaultTimeout } from "bun:test";
import { storageEngines } from "./helpers/storage-engines.ts";
import { registerSource } from "../src/core/sources.ts";
import { hashWebhookToken } from "../src/core/webhooks/tokens.ts";
import { revertMigration, runMigrations } from "../src/core/migrate.ts";
import { migrationIdsFrom, revertLaterThan } from "./helpers/migrations.ts";

setDefaultTimeout(60_000);

for (const { name, open } of storageEngines(process.env.MEMRAIN_TEST_POSTGRES_URL)) describe(`migration 280 (${name})`, () => {
  it("keeps every link, both ways", async () => {
    const db = await open();
    const e = db.storage.engine();
    const hash = hashWebhookToken(`mwh_${"a".repeat(43)}`);
    const links = async () => (await e.query(`SELECT source_id, token_hash, revoked_at FROM webhook_tokens`)).rows;
    const kept = [{ source_id: "notes", token_hash: hash, revoked_at: null }];
    try {
      await registerSource(e, { id: "notes", kind: "vault", pathPrefix: "/notes" });
      await revertLaterThan(e, 280);
      await revertMigration(e, 280);
      await e.query(`INSERT INTO webhook_tokens (integration, source_id, token_hash, owner_key) VALUES ('voicenotes', 'notes', $1, 'operator')`, [hash]);
      expect((await runMigrations(e)).applied.map((m) => m.id)).toEqual(migrationIdsFrom(280));
      expect(await links()).toEqual(kept);
      await expect(Promise.resolve(e.query(`UPDATE webhook_tokens SET token_kek_id = 'k'`))).rejects.toThrow();
      await e.query(`UPDATE webhook_tokens SET token_kek_id = 'k', token_nonce = 'n', token_ciphertext = 'c'`);
      await e.exec(await Bun.file(new URL("../src/core/migrations/280_webhook_link_copy.sql", import.meta.url)).text());

      await revertLaterThan(e, 280);
      await revertMigration(e, 280);
      expect(await links()).toEqual(kept);
      await runMigrations(e);
      expect((await e.query(`SELECT token_hash, token_kek_id FROM webhook_tokens`)).rows).toEqual([{ token_hash: hash, token_kek_id: null }]);
    } finally {
      await db.close();
    }
  });
});
