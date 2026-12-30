/**
 * Migration 275 (the mark on an owner's account): every account starts unmarked, neither a member's
 * account nor a member's sign-in can carry the mark, and the step goes down and up again.
 * Value: protects=a member's account never carrying the mark, and accounts surviving the down;
 * fails_when=a CHECK is lost or opens to a member, or a second run of the step fails;
 * why_new=two new columns; seam=none
 */
import { expect, it, setDefaultTimeout } from "bun:test";
import { storageEngines } from "./helpers/storage-engines.ts";
import { revertMigration, runMigrations } from "../src/core/migrate.ts";
import { migrationIdsFrom, revertLaterThan } from "./helpers/migrations.ts";

setDefaultTimeout(60_000);

for (const { name, open } of storageEngines(process.env.MEMRAIN_TEST_POSTGRES_URL)) it(`marks the owner's account and never a member's (${name})`, async () => {
  const db = await open();
  const e = db.storage.engine();
  const account = (n: number, member: string | null) => e.query(
    `INSERT INTO connector_accounts (id, source_id, provider, principal_ref, account_label, member_id)
     VALUES ($1, 'default', 'google', 'p', $2, $3)`, [`aaaaaaaa-0000-4000-8000-00000000000${n}`, `a${n}@example.test`, member]);
  const state = (hash: string, admin: string | null, member: string | null) => Promise.resolve(e.query(
    `INSERT INTO connector_oauth_states (state_hash, provider, source_id, principal_ref, admin_session_hash, kek_id, nonce, pkce_verifier_enc, requested_scopes, services, redirect_uri, expires_at, member_id, member_session_hash, shared)
     VALUES ($1, 'google', 'default', 'admin:operator', $2, 'c', 'n', 'x', '{}', '{}', 'https://x.test/cb', now() + interval '10 minutes', $3, $4, true)`,
    [hash, admin, member, member === null ? null : "h"]));
  const marks = async () => (await e.query<{ shared: boolean }>(`SELECT shared FROM connector_accounts ORDER BY id`)).rows.map((r) => r.shared);
  const mark = (n: number) => Promise.resolve(e.query(`UPDATE connector_accounts SET shared = true WHERE id = $1`, [`aaaaaaaa-0000-4000-8000-00000000000${n}`]));
  try {
    await e.query(`INSERT INTO members (id) VALUES ('ora')`);
    await account(1, null);
    await account(2, "ora");
    expect(await marks()).toEqual([false, false]);
    await mark(1);
    await expect(mark(2)).rejects.toThrow("connector_accounts_shared");
    await state("a", "s", null);
    await expect(state("b", null, "ora")).rejects.toThrow("connector_oauth_states_shared");

    await revertLaterThan(e, 275);
    await revertMigration(e, 275);
    expect(Number((await e.query<{ n: number }>(`SELECT count(*)::int AS n FROM connector_accounts`)).rows[0]!.n)).toBe(2);
    expect((await runMigrations(e)).applied.map((m) => m.id)).toEqual(migrationIdsFrom(275));
    expect(await marks()).toEqual([false, false]);
    await mark(1);
    await e.exec(await Bun.file(new URL("../src/core/migrations/275_shared_connector_accounts.sql", import.meta.url)).text());
    expect(await marks()).toEqual([true, false]);
  } finally {
    await db.close();
  }
});
