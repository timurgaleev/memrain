/**
 * Migration 274 (where the source of the owner's connect stays): the owner's state may record it, a member's
 * still may not, and the step goes down and up again.
 * Value: protects=the owner's connect, and a member's state never placing a source;
 * fails_when=the rule stays closed to the owner, opens to a member, or the down leaves a state its rule refuses;
 * why_new=the rule of migration 219 is replaced; seam=none
 */
import { expect, it, setDefaultTimeout } from "bun:test";
import { storageEngines } from "./helpers/storage-engines.ts";
import { revertMigration, runMigrations } from "../src/core/migrate.ts";
import { migrationIdsFrom, revertLaterThan } from "./helpers/migrations.ts";

setDefaultTimeout(60_000);

for (const { name, open } of storageEngines(process.env.MEMRAIN_TEST_POSTGRES_URL)) it(`lets the owner's state, and no member's, hold a placement (${name})`, async () => {
  const db = await open();
  const e = db.storage.engine();
  const state = (hash: string, principal: string, revision: number | null) => Promise.resolve(e.query(
    `INSERT INTO connector_oauth_states (state_hash, provider, source_id, principal_ref, kek_id, nonce, pkce_verifier_enc, requested_scopes, services, redirect_uri, expires_at, member_id, member_session_hash, place_expected_revision)
     VALUES ($1, 'google', 'default', $2, 'c', 'n', 'x', '{}', '{}', 'https://x.test/cb', now() + interval '10 minutes', 'ora', 'h', $3)`, [hash, principal, revision]));
  const states = async () => (await e.query<{ state_hash: string }>(`SELECT state_hash FROM connector_oauth_states ORDER BY 1`)).rows.map((r) => r.state_hash);
  try {
    await e.query(`INSERT INTO members (id) VALUES ('ora')`);
    await state("a", "admin:operator", 3);
    await state("b", "member:ora", null);
    await expect(state("c", "member:ora", 3)).rejects.toThrow("connector_oauth_states_placement");
    await revertLaterThan(e, 274);
    await revertMigration(e, 274);
    expect(await states()).toEqual(["b"]);
    await expect(state("a", "admin:operator", 3)).rejects.toThrow("connector_oauth_states_placement");
    expect((await runMigrations(e)).applied.map((m) => m.id)).toEqual(migrationIdsFrom(274));
    await e.exec(await Bun.file(new URL("../src/core/migrations/274_owner_app_placement.sql", import.meta.url)).text());
    await state("a", "admin:operator", 3);
    expect(await states()).toEqual(["a", "b"]);
  } finally {
    await db.close();
  }
});
